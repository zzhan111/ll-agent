import type { AgentModel, ModelOutput, ModelView, ToolCall, TranscriptRow } from "@ll/durable-kernel";
import type { TemplateId } from "../templates.js";

/**
 * Deterministic stand-in for an LLM so the whole state machine (sleep/wake, approvals, crash recovery,
 * memory-driven re-planning) runs with no API key. It is STATELESS: every decision is derived from the
 * durable transcript + memory, exactly like a real model would be. Not a model of reasoning quality.
 */

interface Res { callId: string; tool: string; args: any; payload: any; ok: boolean; rejected: boolean; interrupted: boolean; seq: number }

function results(view: ModelView): Res[] {
  const tools = new Map<string, { tool: string; args: any }>();
  for (const r of view.transcript)
    if (r.kind === "assistant") for (const c of r.payload.toolCalls ?? []) tools.set(c.id, { tool: c.tool, args: c.args });
  return view.transcript
    .filter((r) => (r.kind === "tool_result" || r.kind === "interrupted") && r.callId)
    .map((r) => {
      const t = tools.get(r.callId!) ?? { tool: "?", args: {} };
      return {
        callId: r.callId!, tool: t.tool, args: t.args, payload: r.payload, seq: r.seq,
        ok: r.kind === "tool_result" && r.payload.ok === true,
        rejected: r.payload?.error === "REJECTED_BY_HUMAN",
        interrupted: r.kind === "interrupted",
      };
    });
}
const by = (rs: Res[], tool: string) => rs.filter((r) => r.tool === tool);
const lastOf = <T>(a: T[]) => a[a.length - 1];
const events = (view: ModelView) => view.transcript.filter((r) => r.kind === "user").map((r) => r.payload as { source: string; type: string; payload: any });
const memText = (view: ModelView) => Object.values(view.memory).map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join("\n");
const call = (tool: string, args: unknown): ToolCall => ({ tool, args });

// ------------------------------------------------------------------ SRE-Guard
function sre(view: ModelView): ModelOutput {
  const rs = results(view);
  const alert = events(view).find((e) => e.type === "webhook.sentry")?.payload ?? {};
  const service = alert.service ?? "order-api";

  if (!by(rs, "fetch_logs").length)
    return { content: `收到告警「${alert.title ?? "未知"}」。先并行查日志和代码里相关位置（只读）。`, toolCalls: [call("fetch_logs", { service }), call("repo_search", { query: "discount" })] };
  if (!by(rs, "read_file").length)
    return { content: "日志栈指向 src/orders/service.ts:6，读取源文件确认。", toolCalls: [call("read_file", { path: "src/orders/service.ts" })] };

  const prs = by(rs, "git_create_pr");
  const last = lastOf(prs);
  const propose = (round: number): ModelOutput => {
    const m = memText(view);
    const wantsTest = /测试|test/i.test(m);
    const ticket = /工单|ticket/i.test(m) ? (m.match(/[A-Z]{2,10}-\d+/)?.[0] ?? "OPS-TBD") : null;
    const note = last?.rejected ? String(last.payload.note ?? "") : "";
    const title = `${ticket ? `[${ticket}] ` : ""}fix(orders): guard optional coupon in orderTotal`;
    const diff = [
      "--- a/src/orders/service.ts", "+++ b/src/orders/service.ts", "@@ -3,4 +3,4 @@",
      "   const subtotal = order.items.reduce((s, i) => s + i.price * i.qty, 0);",
      "-  return subtotal - order.coupon.discount;", "+  return subtotal - (order.coupon?.discount ?? 0);",
      ...(wantsTest
        ? ["--- a/src/orders/service.test.ts", "+++ b/src/orders/service.test.ts", "@@ -4,0 +5,6 @@",
           "+test(\"total with coupon\", () => {",
           "+  expect(orderTotal({ id: \"2\", items: [{ sku: \"a\", price: 10, qty: 2 }], coupon: { code: \"C\", discount: 5 } })).toBe(15);",
           "+});"]
        : []),
    ].join("\n");
    const body = [
      "根因：Order.coupon 是可选字段，orderTotal 无条件读取 coupon.discount（见 order-api 日志 10:01:12 / 10:03:44）。",
      wantsTest ? "已按团队规范补充回归单元测试。" : "",
      ticket ? `关联工单：${ticket}` : "",
      note ? `评审意见已采纳：${note}` : "",
    ].filter(Boolean).join("\n");
    return {
      content: round === 1 ? "根因清楚了：coupon 为空时访问 .discount。生成最小修复并提交 PR（将被审批拦截）。"
        : "已根据评审意见和最新团队记忆重新生成 diff，不必重新排查日志，再次提交 PR。",
      toolCalls: [call("git_create_pr", { title, branch: "fix/order-coupon-null", body, diff })],
    };
  };

  if (!last) return propose(1);
  if (last.rejected) return propose(prs.length + 1);
  if (last.interrupted) {
    const check = lastOf(by(rs, "git_list_prs"));
    if (!check || check.seq < last.seq) return { content: "上次提交 PR 被中断，先核查分支上是否已经有 PR。", toolCalls: [call("git_list_prs", { branch: "fix/order-coupon-null" })] };
    const existing = check.payload.result?.prs?.[0];
    if (existing) return { content: `核查发现 PR #${existing.number} 已存在，无需重复提交。${existing.url}`, finish: "done" };
    return propose(prs.length + 1);
  }
  if (last.ok) return { content: `PR #${last.payload.result.number} 已创建：${last.payload.result.url}。告警根因已修复并走完审批。`, finish: "done" };
  return { content: `提交 PR 失败：${last.payload.error}`, finish: "sleep", waitOn: { type: "external" } };
}

// -------------------------------------------------------------- AP-Reconciler
function ap(view: ModelView): ModelOutput {
  const rs = results(view);
  const evs = events(view);
  const first = evs.find((e) => e.type === "im.message")?.payload?.text ?? "";
  const poId = first.match(/PO-\d{4}-\d{4}/)?.[0] ?? "PO-2026-0417";
  const delta = Number(first.match(/多出\s*(\d+(?:\.\d+)?)/)?.[1] ?? 0);

  const po = lastOf(by(rs, "get_purchase_order").filter((r) => r.ok))?.payload.result;
  if (!by(rs, "get_purchase_order").length)
    return { content: `从转发内容里提取到采购单 ${poId}，差额 ${delta} 元。先查采购单。`, toolCalls: [call("get_purchase_order", { po_id: poId })] };
  if (!po) return { content: `查询采购单失败：${lastOf(by(rs, "get_purchase_order"))?.payload.error}，需要人工确认单号。`, finish: "sleep", waitOn: { type: "external" } };

  const vendor = lastOf(by(rs, "lookup_vendor").filter((r) => r.ok))?.payload.result;
  if (!by(rs, "lookup_vendor").length) return { content: `采购单金额 ${po.amount_cny} 元，供应商 ${po.vendor}。查联系方式。`, toolCalls: [call("lookup_vendor", { name: po.vendor })] };
  if (!vendor) return { content: "查不到供应商，需要人工补充。", finish: "sleep", waitOn: { type: "external" } };

  // 1) inquiry to the vendor (external write -> approval)
  const sends = by(rs, "dingtalk_send_message");
  const inquiry = sends[0];
  const inquiryText = (note: string) =>
    `您好，采购单 ${po.po_id}（${po.item}）约定金额 ${po.amount_cny} 元，但我方收到的订单截图实付比采购单多出 ${delta} 元。请核实差额构成（运费/包装费/其他）并回复明细。${note ? `\n（补充要求：${note}）` : ""}`;
  if (!inquiry) return { content: `差额 ${delta} 元需要向供应商核实，拟定话术发钉钉（外发，需审批）。`, toolCalls: [call("dingtalk_send_message", { to: vendor.dingtalk_id, text: inquiryText("") })] };
  if (inquiry.rejected && sends.length === 1)
    return { content: "审批人退回了话术，按意见改写后重新提交。", toolCalls: [call("dingtalk_send_message", { to: vendor.dingtalk_id, text: inquiryText(String(inquiry.payload.note ?? "")) })] };
  if (inquiry.interrupted && !by(rs, "list_sent_messages").length)
    return { content: "上次发送被中断，先核查消息是否已发出。", toolCalls: [call("list_sent_messages", { to: vendor.dingtalk_id })] };
  const inquirySent = sends.find((s) => s.ok) ?? (by(rs, "list_sent_messages")[0]?.payload.result?.messages?.length ? sends[0] : undefined);
  if (!inquirySent) return { content: "核实消息尚未发出，等待人工处理。", finish: "sleep", waitOn: { type: "external" } };

  // 2) arm the 72h reminder
  let timer = lastOf(by(rs, "timer_set").filter((r) => r.ok))?.payload.result as { timerId: string } | undefined;
  if (!by(rs, "timer_set").length)
    return { content: "核实消息已发出。注册 72 小时未回复自动催办的定时器，然后休眠。", toolCalls: [call("timer_set", { delay_hours: 72, reason: "供应商 72 小时未回复，催办" })] };

  const reply = lastOf(evs.filter((e) => e.type === "vendor.reply"));
  const fired = evs.some((e) => e.type === "timer.fired");
  const cancelled = by(rs, "timer_cancel").length > 0;

  // 3) vendor replied -> reconcile
  if (reply) {
    if (timer && !fired && !cancelled)
      return { content: "供应商已回复，取消 72 小时催办定时器。", toolCalls: [call("timer_cancel", { timer_id: timer.timerId })] };
    const text: string = reply.payload.text ?? "";
    const freight = Number(text.match(/(\d+(?:\.\d+)?)\s*元\s*运费/)?.[1] ?? 0);
    const fee = Number(text.match(/(\d+(?:\.\d+)?)\s*元\s*(?:包装费|杂费|手续费)/)?.[1] ?? 0);
    const freightOk = freight > 0 && /实报实销/.test(po.freight_policy ?? "");
    const explained = (freightOk ? freight : 0) + fee;
    const unexplained = Math.round((delta - explained) * 100) / 100;
    const m = memText(view);
    const rule = m.match(/(\d+)\s*元以内.{0,8}(?:杂费|费用).{0,8}(?:放行|通过)/);
    const threshold = rule ? Number(rule[1]) : 0;
    const ruleKey = Object.entries(view.memory).find(([, v]) => rule && String(v).includes(rule[0]))?.[0];

    const evidence = [
      `采购单 ${po.po_id}：${po.item}，约定 ${po.amount_cny} 元（ERP 查询）`,
      `订单截图实付比采购单多 ${delta} 元（IM 转发）`,
      `向 ${vendor.name} 发出核实消息 ${inquirySent.payload.result?.message_id ?? "(已核查)"}`,
      timer ? `已注册 72h 催办定时器 ${timer.timerId}${fired ? "（已触发并催办）" : "（供应商回复后取消）"}` : "",
      `供应商回复：${text}`,
      freight ? `运费 ${freight} 元：采购单条款「${po.freight_policy}」${freightOk ? "，符合" : "，不符合"}` : "",
      fee ? `杂费 ${fee} 元（包装费），${fee <= threshold ? `命中团队规则「${rule![0]}」(${ruleKey})，自动放行` : "未命中任何放行规则"}` : "",
    ].filter(Boolean);

    if (by(rs, "update_case_state").some((r) => r.ok))
      return { content: `案件已推进到待入账（PENDING_BOOKING）。\n证据链：\n${evidence.map((e, i) => `${i + 1}. ${e}`).join("\n")}`, finish: "done" };
    if (unexplained !== 0)
      return { content: `供应商回复只解释了 ${explained} 元，仍有 ${unexplained} 元差额未解释，不能自动放行，请人工裁定。`, finish: "sleep", waitOn: { type: "external", ref: "ruling" } };
    if (fee > threshold)
      return { content: `差额已解释清楚（运费 ${freight} + 包装费 ${fee}）。但 ${fee} 元杂费不在任何团队放行规则内，请人工裁定；也可以在记忆面板新增规则后点 Resume。`, finish: "sleep", waitOn: { type: "external", ref: "ruling" } };
    return {
      content: `差额完全解释，且杂费 ${fee} 元 ≤ 团队规则 ${threshold} 元，推进到待入账并写入证据链。`,
      toolCalls: [call("update_case_state", { status: "PENDING_BOOKING", evidence, note: `杂费规则 ${ruleKey}` })],
    };
  }

  // 4) 72h passed with no reply -> reminder (external write -> approval)
  if (fired) {
    const reminded = sends.length > 1;
    if (!reminded) return { content: "72 小时未收到回复，起草催办消息（外发，需审批）。", toolCalls: [call("dingtalk_send_message", { to: vendor.dingtalk_id, text: `您好，关于采购单 ${po.po_id} 的差额核实（多出 ${delta} 元）已超过 72 小时未收到回复，麻烦尽快确认，谢谢。` })] };
    return { content: "催办已处理，继续等待供应商回复。", finish: "sleep", waitOn: { type: "external" } };
  }
  return { content: "核实消息已发出，已注册 72 小时催办定时器。休眠等待。", finish: "sleep", waitOn: { type: "timer", ref: timer?.timerId } };
}

export function createMockModel(template: TemplateId): AgentModel {
  return { async next(view) { return template === "sre-guard" ? sre(view) : ap(view); } };
}
