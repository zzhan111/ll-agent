/**
 * Fake gateway for console development.
 *
 * Implements the `/api/*` surface of docs/CONTRACT.md with in-memory state and a scripted,
 * kernel-shaped simulation of the two demo scenarios (SRE-Guard, AP-Reconciler).
 * It is plausible, not faithful: there is no real model and no SQLite.
 *
 * Run:  pnpm --filter @ll/console fake-gateway        (plain `node`, Node >= 23.6 strips types)
 * Env:  PORT=4000  CONSOLE_TOKEN=dev-console-token  FAKE_STEP_MS=900  FAKE_CHAOS=1 (simulate a crash
 *       while the approved PR executes → INTERRUPTED + re-proposal)
 *
 * Only erasable TypeScript syntax is used so Node's built-in type stripping can run it.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";

const PORT = Number(process.env.PORT ?? 4000);
const TOKEN = process.env.CONSOLE_TOKEN ?? "dev-console-token";
const STEP = Number(process.env.FAKE_STEP_MS ?? 900);
const CHAOS = process.env.FAKE_CHAOS === "1";

// ------------------------------------------------------------------ virtual clock
let offsetMs = 0;
const now = () => Date.now() + offsetMs;
const clockInfo = () => ({ now: now(), realNow: Date.now(), offsetMs });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const shortId = () => randomUUID().replace(/-/g, "").slice(0, 12);
const hash6 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);

// ------------------------------------------------------------------ fake "world" (tool proxies)
type WorldEffect = { id: number; idem_key: string; system: string; kind: string; payload: any; created_at: number };
type CallLog = { id: number; at: number; caller: string; tool: string; task_id: string; outcome: string; detail: string | null };
const world: Record<string, { effects: WorldEffect[]; calls: CallLog[] }> = {
  tech: { effects: [], calls: [] },
  finance: { effects: [], calls: [] },
};
let worldSeq = 0;
function logCall(domain: string, tool: string, taskId: string, outcome: string, key?: string) {
  const w = world[domain]!;
  w.calls.push({
    id: w.calls.length + 1, at: now(), caller: `host-${domain}`, tool, task_id: taskId, outcome,
    detail: key ? JSON.stringify({ key }) : null,
  });
}
function worldRecord(domain: string, key: string, system: string, kind: string, payload: any): WorldEffect {
  const w = world[domain]!;
  const ex = w.effects.find((e) => e.idem_key === key);
  if (ex) return ex;
  const e = { id: ++worldSeq, idem_key: key, system, kind, payload, created_at: now() };
  w.effects.push(e);
  return e;
}

// ------------------------------------------------------------------ gateway tables
type Approval = {
  outboxId: string; domain: string; taskId: string; tool: string; args: any; summary: string;
  status: "PENDING" | "APPROVED" | "REJECTED"; decidedBy: string | null; decisionNote: string | null;
  createdAt: number; decidedAt: number | null; card: any;
};
const approvals: Approval[] = [];
type ImMessage = {
  id: string; channel: "dingtalk" | "wecom"; kind: "card" | "text"; conversationId: string; to: string;
  title?: string; text: string; outboxId?: string; domain?: string; taskId?: string; createdAt: number;
};
const imOutbox: ImMessage[] = [];
type GlobalTimer = {
  timerId: string; taskId: string; domain: string; fireAt: number; status: "ARMED" | "FIRED" | "CANCELLED";
  attempts: number; nextAttemptAt: number; payload: any; createdAt: number; firedAt: number | null;
};
const timers: GlobalTimer[] = [];
const idem = new Map<string, any>();

// ------------------------------------------------------------------ mini kernel
type Waiter = { kind: string; ref?: string; resolve: (v: any) => void };
class FakeTask {
  meta: { taskId: string; domain: string; template: string };
  title: string;
  createdAt = now();
  task = { status: "RUNNING", waitOn: null as any, epoch: 0, restartCount: 0, dirty: false, lastError: null as string | null, updatedAt: now() };
  transcript: any[] = [];
  effects: any[] = [];
  outbox: any[] = [];
  memory: Record<string, unknown> = {};
  business: Record<string, unknown> = {};
  memoryHistory: any[] = [];
  timers: any[] = [];
  audit: any[] = [];
  waiter: Waiter | null = null;
  parked: any = null;
  callN = 0;

  constructor(taskId: string, domain: string, template: string, title: string) {
    this.meta = { taskId, domain, template };
    this.title = title;
  }

  snapshot() {
    return {
      meta: this.meta, task: this.task, transcript: this.transcript, effects: this.effects, outbox: this.outbox,
      memory: this.memory, business: this.business, memoryHistory: this.memoryHistory, timers: this.timers,
      audit: this.audit, auditIntact: true,
    };
  }
  summary() {
    return {
      taskId: this.meta.taskId, domain: this.meta.domain, template: this.meta.template, title: this.title,
      status: this.task.status, waitOn: this.task.waitOn,
      pendingApprovals: this.outbox.filter((o) => o.status === "PENDING").length,
      epoch: this.task.epoch, restartCount: this.task.restartCount, updatedAt: this.task.updatedAt, createdAt: this.createdAt,
    };
  }
  touch() { this.task.updatedAt = now(); }
  append(kind: string, payload: any, callId: string | null = null): number {
    const seq = this.transcript.length + 1;
    this.transcript.push({ seq, kind, callId, payload, createdAt: now() });
    this.touch();
    return seq;
  }
  log(actor: string, action: string, detail?: unknown) {
    const prev = this.audit.length ? this.audit[this.audit.length - 1].hash : "0".repeat(64);
    const at = now();
    const d = detail === undefined ? null : JSON.stringify(detail ?? null);
    const hash = createHash("sha256").update(`${prev}|${actor}|${action}|${d ?? ""}|${at}`).digest("hex");
    this.audit.push({ seq: this.audit.length + 1, actor, action, detail: detail ?? null, prev_hash: prev, hash, at });
  }
  setState(ns: "memory" | "business", key: string, value: unknown, actor: string): number {
    const target = ns === "memory" ? this.memory : this.business;
    const old = key in target ? JSON.stringify(target[key]) : null;
    target[key] = value;
    const version = this.memoryHistory.filter((h) => h.ns === ns && h.key === key).length + 1;
    this.memoryHistory.push({
      id: this.memoryHistory.length + 1, ns, key, old_value: old, new_value: JSON.stringify(value ?? null), actor, at: now(),
    });
    return version;
  }
  claim() { this.task.epoch++; this.task.status = "RUNNING"; this.task.waitOn = null; this.touch(); }
  sleepOn(waitOn: any) { this.task.status = "SLEEPING"; this.task.waitOn = waitOn; this.touch(); }
  wait(kind: string, ref?: string): Promise<any> {
    return new Promise((resolve) => { this.waiter = { kind, ref, resolve }; });
  }
  /** Wake the scripted agent if it is waiting for `kind`. */
  wake(kind: string, value: any, ref?: string): boolean {
    const w = this.waiter;
    if (!w || w.kind !== kind || (w.ref && ref && w.ref !== ref)) return false;
    this.waiter = null;
    this.claim();
    w.resolve(value);
    return true;
  }
  newCallId() { return `call_${++this.callN}_${shortId().slice(0, 6)}`; }

  async think(content: string | null, calls: { tool: string; args: any }[] = []) {
    await sleep(STEP);
    const toolCalls = calls.map((c) => ({ id: this.newCallId(), ...c }));
    this.append("assistant", { content, toolCalls });
    return toolCalls;
  }

  async readTool(call: { id: string; tool: string; args: any }, result: any, opts: { replayOnce?: boolean } = {}) {
    const idemKey = `${this.meta.taskId}:${call.id}`;
    const seq = this.append("tool_intent", { tool: call.tool, args: call.args, risk: "read" }, call.id);
    const eff = {
      callId: call.id, tool: call.tool, args: call.args, replay: "safe", risk: "read", state: "INTENT",
      attempts: 1, idempotencyKey: idemKey, intentSeq: seq, resultSeq: null as number | null, updatedAt: now(),
    };
    this.effects.push(eff);
    this.log("kernel", "effect.intent", { callId: call.id, tool: call.tool });
    await sleep(STEP);
    if (opts.replayOnce) {
      // the host process "crashed" mid-call; on restart the safe read is replayed automatically
      logCall(this.meta.domain, call.tool, this.meta.taskId, "CRASH", idemKey);
      this.task.epoch++;
      this.task.restartCount++;
      eff.attempts++;
      this.log("kernel", "effect.replay", { callId: call.id, attempt: eff.attempts });
      await sleep(STEP);
    }
    logCall(this.meta.domain, call.tool, this.meta.taskId, "OK", idemKey);
    const r = this.append("tool_result", { ok: true, result }, call.id);
    eff.state = "DONE"; eff.resultSeq = r; eff.updatedAt = now();
    this.log("kernel", "effect.done", { callId: call.id, tool: call.tool });
  }

  /** Write tool → outbox interceptor → approval card → sleep until decided. Returns the decision. */
  async writeTool(call: { id: string; tool: string; args: any }, summary: string, cardTitle: string) {
    const outboxId = `ob_${shortId()}`;
    const idemKey = `${this.meta.taskId}:${call.id}`;
    const seq = this.append("tool_intent", { tool: call.tool, args: call.args, risk: "write", outboxId, status: "PENDING_APPROVAL" }, call.id);
    const eff = {
      callId: call.id, tool: call.tool, args: call.args, replay: "unsafe", risk: "write", state: "PENDING_APPROVAL",
      attempts: 0, idempotencyKey: idemKey, intentSeq: seq, resultSeq: null as number | null, updatedAt: now(),
    };
    this.effects.push(eff);
    const ob = {
      id: outboxId, callId: call.id, tool: call.tool, args: call.args, summary, status: "PENDING",
      cardRef: null as string | null, notifiedAt: null as number | null, decidedBy: null as string | null,
      decisionNote: null as string | null, decisionProof: null as string | null, decidedAt: null as number | null,
      idempotencyKey: idemKey, createdAt: now(),
    };
    this.outbox.push(ob);
    this.log("kernel", "outbox.created", { outboxId, tool: call.tool, callId: call.id });
    await sleep(200);
    pushApproval(this, ob, cardTitle);
    ob.cardRef = `card-${outboxId}`; ob.notifiedAt = now();
    this.log("kernel", "outbox.notified", { outboxId });
    this.sleepOn({ type: "outbox", ref: outboxId });
    const d = await this.wait("decision", outboxId);
    return { ...d, eff, ob };
  }

  async executeApproved(eff: any, ob: any, run: () => any, opts: { crash?: boolean } = {}) {
    eff.state = "INTENT"; eff.attempts++; eff.updatedAt = now();
    ob.status = "EXECUTING";
    this.log("kernel", "effect.execute_approved", { callId: eff.callId, outboxId: ob.id });
    await sleep(STEP);
    if (opts.crash) {
      logCall(this.meta.domain, eff.tool, this.meta.taskId, "CRASH", eff.idempotencyKey);
      this.task.epoch++;
      this.task.restartCount++;
      const seq = this.append("interrupted", {
        status: "INTERRUPTED", tool: eff.tool, attempts: eff.attempts, idempotencyKey: eff.idempotencyKey,
        message: "INTERRUPTED: 该工具调用在上次执行中途被中断，外部系统是否已生效未知，且该工具不允许自动重跑。请先用只读工具核查外部系统的当前状态，再决定是否重新发起。",
      }, eff.callId);
      eff.state = "INTERRUPTED"; eff.resultSeq = seq; eff.updatedAt = now();
      ob.status = "INTERRUPTED";
      this.log("kernel", "effect.interrupted", { callId: eff.callId, tool: eff.tool, replay: eff.replay });
      return null;
    }
    const result = run();
    logCall(this.meta.domain, eff.tool, this.meta.taskId, "OK", eff.idempotencyKey);
    const r = this.append("tool_result", { ok: true, result }, eff.callId);
    eff.state = "DONE"; eff.resultSeq = r; eff.updatedAt = now();
    ob.status = "EXECUTED";
    this.log("kernel", "effect.done", { callId: eff.callId, tool: eff.tool });
    return result;
  }

  finish(content: string) {
    this.append("assistant", { content, toolCalls: [] });
    this.task.status = "DONE"; this.task.waitOn = null; this.touch();
  }
  async sleepExternal(content: string, ref?: string) {
    await sleep(STEP);
    this.append("assistant", { content, toolCalls: [] });
    this.sleepOn(ref ? { type: "external", ref } : { type: "external" });
  }
}

const tasks = new Map<string, FakeTask>();
const key = (domain: string, taskId: string) => `${domain}/${taskId}`;

function pushApproval(t: FakeTask, ob: any, title: string) {
  const conv = t.meta.domain === "tech" ? "cid-sre-oncall" : "cid-finance-ap";
  const card = {
    cardRef: `card-${ob.id}`, cardTemplateId: "approval-card.v1", conversationId: conv,
    title, markdown: ob.summary, buttons: ["同意执行", "拒绝并纠偏"],
  };
  approvals.push({
    outboxId: ob.id, domain: t.meta.domain, taskId: t.meta.taskId, tool: ob.tool, args: ob.args, summary: ob.summary,
    status: "PENDING", decidedBy: null, decisionNote: null, createdAt: now(), decidedAt: null, card,
  });
  imOutbox.push({
    id: `im_${shortId()}`, channel: "dingtalk", kind: "card", conversationId: conv,
    to: t.meta.domain === "tech" ? "SRE 值班群" : "财务 AP 群", title, text: ob.summary, outboxId: ob.id,
    domain: t.meta.domain, taskId: t.meta.taskId, createdAt: now(),
  });
}
function postText(t: FakeTask, text: string) {
  imOutbox.push({
    id: `im_${shortId()}`, channel: "dingtalk", kind: "text",
    conversationId: t.meta.domain === "tech" ? "cid-sre-oncall" : "cid-finance-ap",
    to: t.meta.domain === "tech" ? "SRE 值班群" : "财务 AP 群", text, domain: t.meta.domain, taskId: t.meta.taskId, createdAt: now(),
  });
}
const memoryLines = (t: FakeTask) =>
  Object.entries(t.memory).map(([k, v]) => `${k} = ${typeof v === "string" ? v : JSON.stringify(v)}`);

// ------------------------------------------------------------------ SRE-Guard script
const DIFF_V1 = `--- a/src/orders/service.ts
+++ b/src/orders/service.ts
@@ -4,5 +4,5 @@ export function orderTotal(order: Order): number {
   const subtotal = order.items.reduce((s, i) => s + i.price * i.qty, 0);
-  // BUG: order.coupon is optional, but we read .discount unconditionally.
-  return subtotal - order.coupon.discount;
+  return subtotal - order.coupon!.discount;
 }`;
const DIFF_V2 = `--- a/src/orders/service.ts
+++ b/src/orders/service.ts
@@ -4,5 +4,5 @@ export function orderTotal(order: Order): number {
   const subtotal = order.items.reduce((s, i) => s + i.price * i.qty, 0);
-  // BUG: order.coupon is optional, but we read .discount unconditionally.
-  return subtotal - order.coupon.discount;
+  return subtotal - (order.coupon?.discount ?? 0);
 }
--- a/src/orders/service.test.ts
+++ b/src/orders/service.test.ts
@@ -3,3 +3,7 @@ test("total without coupon", () => {
   expect(orderTotal({ id: "1", items: [{ sku: "a", price: 10, qty: 2 }] })).toBe(20);
 });
+
+test("total with coupon", () => {
+  expect(orderTotal({ id: "2", items: [{ sku: "a", price: 10, qty: 2 }], coupon: { code: "C5", discount: 5 } })).toBe(15);
+});`;

async function sreScript(t: FakeTask) {
  let [c] = await t.think("收到 Sentry 告警：order-api 出现 TypeError（读取 undefined 的 discount）。先拉取服务日志确认影响面。", [
    { tool: "fetch_logs", args: { service: "order-api", since: "15m" } },
  ]);
  await t.readTool(c!, {
    service: "order-api",
    lines: [
      "2026-11-20T10:01:12Z ERROR TypeError: Cannot read properties of undefined (reading 'discount')",
      "2026-11-20T10:01:12Z ERROR     at orderTotal (src/orders/service.ts:6:28)",
      "2026-11-20T10:01:12Z INFO  order=ORD-88213 has no coupon field",
    ],
  }, { replayOnce: true });
  [c] = await t.think("堆栈指向 orderTotal。搜索代码库里 coupon.discount 的用法。", [
    { tool: "repo_search", args: { query: "coupon.discount" } },
  ]);
  await t.readTool(c!, { hits: [{ path: "src/orders/service.ts", line: 6, text: "  return subtotal - order.coupon.discount;" }] });
  [c] = await t.think(null, [{ tool: "read_file", args: { path: "src/orders/service.ts" } }]);
  await t.readTool(c!, { path: "src/orders/service.ts", content: "export function orderTotal(order: Order): number {\n  …\n  return subtotal - order.coupon.discount;\n}" });

  [c] = await t.think("根因：Order.coupon 是可选字段，却被无条件读取 .discount。准备提交修复 PR（需要人工审批）。", [
    { tool: "git_create_pr", args: { title: "fix(orders): 修复无优惠券订单的空指针", branch: "fix/order-total-npe", diff: DIFF_V1, body: "Sentry: order-api TypeError" } },
  ]);
  let d = await t.writeTool(c!, "git_create_pr「fix(orders): 修复无优惠券订单的空指针」→ acme/shop，分支 fix/order-total-npe（+1 −2）", "SRE-Guard 请求创建 PR");

  let attempt = 1;
  for (;;) {
    if (d.decision === "APPROVED") {
      const crash = CHAOS && attempt === 2 && !(t as any).crashed;
      if (crash) (t as any).crashed = true;
      const res = await t.executeApproved(d.eff, d.ob, () => {
        const e = worldRecord("tech", d.eff.idempotencyKey, "git", "pull_request", {
          number: 100 + world.tech!.effects.filter((x) => x.system === "git").length + 1,
          title: d.eff.args.title, branch: d.eff.args.branch, diff: d.eff.args.diff, body: d.eff.args.body ?? "",
        });
        e.payload.url = `https://git.example.internal/acme/shop/pull/${e.payload.number}`;
        return { number: e.payload.number, url: e.payload.url };
      }, { crash });
      if (!res) {
        // INTERRUPTED: verify with a read-only call, then re-propose (same diff)
        const [chk] = await t.think("上一次创建 PR 的执行被中断，外部状态未知。先只读核查 Git 上是否已经存在该分支的 PR。", [
          { tool: "repo_search", args: { query: "fix/order-total-npe" } },
        ]);
        await t.readTool(chk!, { hits: [] });
        const [again] = await t.think("核查结果：PR 并未创建。重新发起同一修复（需再次审批）。", [{ tool: "git_create_pr", args: d.eff.args }]);
        d = await t.writeTool(again!, d.ob.summary, "SRE-Guard 请求创建 PR（中断后重新发起）");
        continue;
      }
      await sleep(STEP);
      postText(t, `✅ 已创建修复 PR #${res.number}：${res.url}\n根因：Order.coupon 为可选字段时读取 .discount 抛出 TypeError。`);
      t.finish(`已创建 PR #${res.number}（${res.url}）。根因：Order.coupon 为可选字段，orderTotal 无条件读取 .discount。修复已按团队规范补充单测，等待 CI 与 Code Review。`);
      return;
    }
    // REJECTED (with resume:false the gateway already parked the task until /resume)
    await sleep(STEP);
    attempt++;
    const mem = memoryLines(t);
    const content = mem.length
      ? `收到纠偏意见「${d.note ?? "（无备注）"}」。已读取团队记忆：${mem.join("；")}。按规范重写：使用可选链 + 默认值，并补充单元测试。`
      : `收到纠偏意见「${d.note ?? "（无备注）"}」。改用可选链 + 默认值，并补充单元测试。`;
    [c] = await t.think(content, [
      { tool: "git_create_pr", args: { title: "fix(orders): coupon 可选时按 0 折扣计算并补充单测", branch: "fix/order-total-npe-v2", diff: DIFF_V2, body: `Sentry: order-api TypeError\n纠偏：${d.note ?? ""}` } },
    ]);
    d = await t.writeTool(c!, "git_create_pr「fix(orders): coupon 可选时按 0 折扣计算并补充单测」→ acme/shop，分支 fix/order-total-npe-v2（+5 −2）", "SRE-Guard 请求创建 PR（第 2 版）");
  }
}

// ------------------------------------------------------------------ AP-Reconciler script
const PO = { po_id: "PO-2026-0417", vendor: "闲鱼回收商·老周", item: "二手办公椅 x4", amount_cny: 1280, status: "待核销", requester: "李敏", freight: "运费实报实销" };
const VENDOR = { name: "闲鱼回收商·老周", dingtalk_id: "ext_laozhou", contact: "138****0021" };

async function financeScript(t: FakeTask) {
  let [c] = await t.think("识别到对账差异：PO-2026-0417 实付 1600 元，采购单 1280 元，差额 320 元。先查采购单与供应商。", [
    { tool: "get_purchase_order", args: { po_id: "PO-2026-0417" } },
  ]);
  await t.readTool(c!, PO);
  [c] = await t.think(null, [{ tool: "lookup_vendor", args: { name: "闲鱼回收商·老周" } }]);
  await t.readTool(c!, VENDOR);

  const ask = "您好，这里是 Acme 财务。采购单 PO-2026-0417（二手办公椅 x4）约定金额 1280 元，实付 1600 元，差额 320 元，麻烦说明差额构成并提供凭证，谢谢！";
  [c] = await t.think("差额来源不明，需要向供应商询问（对外发消息需审批）。", [
    { tool: "dingtalk_send_message", args: { to: "ext_laozhou", text: ask } },
  ]);
  let d = await t.writeTool(c!, `dingtalk_send_message → 闲鱼回收商·老周：「${ask.slice(0, 40)}…」`, "AP-Reconciler 请求发送钉钉消息");
  while (d.decision !== "APPROVED") {
    await sleep(STEP);
    [c] = await t.think(`收到纠偏「${d.note ?? ""}」，调整措辞后重新请求发送。`, [
      { tool: "dingtalk_send_message", args: { to: "ext_laozhou", text: ask.replace("麻烦", "烦请") } },
    ]);
    d = await t.writeTool(c!, "dingtalk_send_message → 闲鱼回收商·老周（修改后）", "AP-Reconciler 请求发送钉钉消息");
  }
  await t.executeApproved(d.eff, d.ob, () => {
    const e = worldRecord("finance", d.eff.idempotencyKey, "dingtalk", "message", { to: d.eff.args.to, text: d.eff.args.text });
    return { message_id: `msg_${e.id}`, to: d.eff.args.to };
  });

  [c] = await t.think("已发出询问。设置 72 小时未回复提醒，然后休眠等待回复。", [
    { tool: "timer_set", args: { delay_hours: 72, reason: "供应商 72 小时未回复则催办" } },
  ]);
  const timerId = `${t.meta.taskId}:${c!.id}`;
  armTimer(t, timerId, 72);
  await t.readTool(c!, { timerId, delay_hours: 72 });
  await sleep(STEP);
  t.append("assistant", { content: "等待供应商回复中（72 小时后自动提醒）。", toolCalls: [] });
  t.sleepOn({ type: "timer", ref: timerId });

  // either the timer fires or the vendor replies
  let ev = await t.wait("wake");
  if (ev.kind === "timer") {
    const remind = "您好，关于 PO-2026-0417 的 320 元差额，3 天前已向您询问，至今未收到回复，烦请尽快说明，谢谢。";
    [c] = await t.think("72 小时内未收到供应商回复，发送催办消息（需审批）。", [
      { tool: "dingtalk_send_message", args: { to: "ext_laozhou", text: remind } },
    ]);
    d = await t.writeTool(c!, `dingtalk_send_message → 闲鱼回收商·老周：「${remind.slice(0, 36)}…」`, "AP-Reconciler 请求发送催办消息");
    if (d.decision === "APPROVED") {
      await t.executeApproved(d.eff, d.ob, () => {
        const e = worldRecord("finance", d.eff.idempotencyKey, "dingtalk", "message", { to: d.eff.args.to, text: d.eff.args.text });
        return { message_id: `msg_${e.id}`, to: d.eff.args.to };
      });
    }
    await t.sleepExternal("已催办，继续等待供应商回复。");
    ev = await t.wait("wake");
  }
  // vendor replied
  for (const tm of timers) if (tm.taskId === t.meta.taskId && tm.status === "ARMED") cancelTimer(t, tm);
  await sleep(STEP);
  t.append("assistant", {
    content: "供应商说明：305 元运费 + 15 元包装费。采购单约定「运费实报实销」，305 元可直接核销；但 15 元包装费没有任何约定，我没有处理这类费用的规则，需要财务裁定后再继续。",
    toolCalls: [],
  });
  postText(t, "❓ PO-2026-0417 差额 320 元 = 305 元运费 + 15 元包装费。运费按采购单约定可核销；15 元包装费无约定，请财务在控制台写入裁定规则后点 Resume。");
  t.sleepOn({ type: "external", ref: "ruling" });

  for (;;) {
    await t.wait("resume");
    await sleep(STEP);
    const mem = memoryLines(t);
    if (!mem.length) {
      t.append("assistant", { content: "仍未找到包装费相关的裁定规则（记忆为空），继续等待财务裁定。", toolCalls: [] });
      t.sleepOn({ type: "external", ref: "ruling" });
      continue;
    }
    t.append("assistant", {
      content: `已读取裁定规则：${mem.join("；")}。据此：305 元运费按约定核销，15 元包装费按规则处理，案件转入待入账。`,
      toolCalls: [],
    });
    const evidence = [
      { kind: "purchase_order", ref: "PO-2026-0417", note: "约定金额 1280 元，运费实报实销" },
      { kind: "payment", ref: "闲鱼订单实付", note: "实付 1600 元" },
      { kind: "vendor_reply", ref: "钉钉 ext_laozhou", note: "305 元运费 + 15 元包装费" },
      { kind: "ruling", ref: Object.keys(t.memory).join(","), note: mem.join("；") },
    ];
    t.setState("business", "case", "PENDING_BOOKING", "tool:case_update");
    t.log("tool:case_update", "business.set", { key: "case" });
    t.setState("business", "breakdown", { freight_cny: 305, packaging_cny: 15, total_diff_cny: 320 }, "tool:case_update");
    t.log("tool:case_update", "business.set", { key: "breakdown" });
    t.setState("business", "evidence", evidence, "tool:case_update");
    t.log("tool:case_update", "business.set", { key: "evidence" });
    await sleep(STEP);
    postText(t, "📒 PO-2026-0417 已转入待入账：差额 320 元（运费 305 + 包装费 15），证据 4 项已归档。");
    t.finish("对账完成：PO-2026-0417 差额 320 元已拆分并附证据，案件状态 PENDING_BOOKING，等待会计入账。");
    return;
  }
}

// ------------------------------------------------------------------ timers
function armTimer(t: FakeTask, timerId: string, hours: number) {
  const fireAt = now() + hours * 3600_000;
  const payload = { reason: "供应商 72 小时未回复则催办" };
  timers.push({ timerId, taskId: t.meta.taskId, domain: t.meta.domain, fireAt, status: "ARMED", attempts: 0, nextAttemptAt: 0, payload, createdAt: now(), firedAt: null });
  t.timers.push({ timer_id: timerId, fire_at: fireAt, status: "ARMED", payload: JSON.stringify(payload) });
}
function cancelTimer(t: FakeTask, tm: GlobalTimer) {
  tm.status = "CANCELLED";
  const local = t.timers.find((x) => x.timer_id === tm.timerId);
  if (local) local.status = "CANCELLED";
  t.log("kernel", "timer.cancelled", { timerId: tm.timerId });
}
function fireDue(): GlobalTimer[] {
  const fired: GlobalTimer[] = [];
  for (const tm of timers) {
    if (tm.status !== "ARMED" || tm.fireAt > now()) continue;
    tm.status = "FIRED"; tm.firedAt = now(); tm.attempts++;
    fired.push(tm);
    const t = tasks.get(key(tm.domain, tm.taskId));
    if (!t) continue;
    const reqId = `timer:${tm.timerId}`;
    t.log("timer", "event:timer.fired", { requestId: reqId });
    const local = t.timers.find((x) => x.timer_id === tm.timerId);
    if (local) local.status = "FIRED";
    t.append("user", { source: "timer", type: "timer.fired", payload: { timerId: tm.timerId, scheduledFor: tm.fireAt, firedAt: now(), payload: tm.payload } });
    t.wake("wake", { kind: "timer" });
  }
  return fired;
}

// ------------------------------------------------------------------ demo triggers
function startTask(t: FakeTask, run: (t: FakeTask) => Promise<void>) {
  tasks.set(key(t.meta.domain, t.meta.taskId), t);
  t.claim();
  run(t).catch((e) => {
    t.task.status = "FAILED"; t.task.lastError = String(e?.stack ?? e); t.touch();
    console.error(e);
  });
}
function demoSentry(requestId: string) {
  const taskId = `sre-${hash6(requestId)}`;
  if (tasks.has(key("tech", taskId))) return { ok: true, duplicate: true, domain: "tech", taskId };
  const t = new FakeTask(taskId, "tech", "sre-guard", "order-api: TypeError reading 'discount'");
  const payload = {
    event_id: requestId, title: "TypeError: Cannot read properties of undefined (reading 'discount')",
    service: "order-api", level: "error", culprit: "orderTotal(src/orders/service.ts)",
    message: "Cannot read properties of undefined (reading 'discount')",
  };
  t.log("webhook", "event:webhook.sentry", { requestId });
  t.append("user", { source: "webhook", type: "webhook.sentry", payload });
  startTask(t, sreScript);
  return { ok: true, duplicate: false, domain: "tech", taskId, status: "RUNNING", waitOn: null };
}
function demoFinance(requestId: string, text?: string) {
  const taskId = `ap-${hash6(requestId)}`;
  if (tasks.has(key("finance", taskId))) return { ok: true, duplicate: true, domain: "finance", taskId };
  const t = new FakeTask(taskId, "finance", "ap-reconciler", "PO-2026-0417 对账差额 320 元");
  const payload = {
    sender: "李敏", conversationId: "cid-finance-ap", msgId: requestId,
    text: text ?? "【转发】闲鱼回收订单 PO-2026-0417，实付 1600 元，比采购单 1280 多出 320 元，帮忙核一下？",
  };
  t.log("dingtalk", "event:im.message", { requestId });
  t.append("user", { source: "dingtalk", type: "im.message", payload });
  startTask(t, financeScript);
  return { ok: true, duplicate: false, domain: "finance", taskId, status: "RUNNING", waitOn: null };
}

// ------------------------------------------------------------------ HTTP
type Res = { status: number; body: any };
const ok = (body: any): Res => ({ status: 200, body });
const err = (status: number, error: string): Res => ({ status, body: { ok: false, error } });

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return null; }
}

function withIdem(reqId: string | undefined, fn: () => Res): Res {
  if (!reqId) return err(400, "MISSING_REQUEST_ID");
  const seen = idem.get(reqId);
  if (seen) return { status: seen.status, body: { ...seen.body, duplicate: true } };
  const r = fn();
  idem.set(reqId, r);
  return r;
}

async function route(method: string, path: string, q: URLSearchParams, body: any, reqId: string | undefined): Promise<Res> {
  let m: RegExpMatchArray | null;
  if (method === "GET" && path === "/api/overview") {
    const list = [...tasks.values()].map((t) => t.summary()).sort((a, b) => b.createdAt - a.createdAt);
    return ok({ tasks: list, approvals: { pending: approvals.filter((a) => a.status === "PENDING").length }, clock: clockInfo() });
  }
  if (method === "GET" && (m = path.match(/^\/api\/tasks\/([a-z]+)\/([\w-]+)$/))) {
    const t = tasks.get(key(m[1]!, m[2]!));
    return t ? ok(t.snapshot()) : err(404, "TASK_NOT_FOUND");
  }
  if (method === "GET" && path === "/api/approvals") {
    const s = q.get("status") ?? "PENDING";
    const list = approvals.filter((a) => s === "ALL" || a.status === s).sort((a, b) => b.createdAt - a.createdAt);
    return ok(list);
  }
  if (method === "POST" && (m = path.match(/^\/api\/approvals\/([\w-]+)\/decision$/))) {
    const outboxId = m[1]!;
    return withIdem(reqId, () => {
      const a = approvals.find((x) => x.outboxId === outboxId);
      if (!a) return err(404, "APPROVAL_NOT_FOUND");
      const t = tasks.get(key(a.domain, a.taskId))!;
      const ob = t.outbox.find((o) => o.id === outboxId);
      if (!ob) return err(404, "OUTBOX_NOT_FOUND");
      if (ob.status !== "PENDING") return ok({ ok: false, error: `OUTBOX_ALREADY_${ob.status}` });
      const action = body.action;
      if (action !== "approve" && action !== "reject") return err(400, "BAD_ACTION");
      const decision = action === "approve" ? "APPROVED" : "REJECTED";
      const actor = body.actor ?? "console";
      const note = body.note ?? null;
      t.log("console", "event:outbox.decision", { requestId: reqId });
      ob.status = decision; ob.decidedBy = actor; ob.decisionNote = note; ob.decidedAt = now();
      if (decision === "APPROVED") ob.decisionProof = createHash("sha256").update(`proof|${outboxId}`).digest("hex");
      t.log(actor, `outbox.${decision.toLowerCase()}`, { outboxId, note });
      a.status = decision; a.decidedBy = actor; a.decisionNote = note; a.decidedAt = now();
      if (decision === "REJECTED") {
        const eff = t.effects.find((e) => e.callId === ob.callId);
        const seq = t.append("tool_result", { ok: false, error: "REJECTED_BY_HUMAN", note, decidedBy: actor }, ob.callId);
        if (eff) { eff.state = "REJECTED"; eff.resultSeq = seq; eff.updatedAt = now(); }
        if (body.resume === false) {
          // stay asleep; the parked decision is handed to the agent when /resume arrives
          t.parked = { decision, note, resume: false };
          t.sleepOn({ type: "external", ref: "resume" });
          return ok({ ok: true, duplicate: false, outboxId, status: decision, task: { status: t.task.status, waitOn: t.task.waitOn } });
        }
      }
      t.wake("decision", { decision, note, resume: body.resume }, outboxId);
      return ok({ ok: true, duplicate: false, outboxId, status: decision, task: { status: t.task.status, waitOn: t.task.waitOn } });
    });
  }
  if (method === "POST" && (m = path.match(/^\/api\/tasks\/([a-z]+)\/([\w-]+)\/(memory|resume|vendor-reply)$/))) {
    const t = tasks.get(key(m[1]!, m[2]!));
    if (!t) return err(404, "TASK_NOT_FOUND");
    const op = m[3];
    return withIdem(reqId, () => {
      const actor = body.actor ?? "console";
      if (op === "memory") {
        if (!body.key || typeof body.key !== "string") return err(400, "KEY_REQUIRED");
        const ns = body.ns === "business" ? "business" : "memory";
        t.log("console", "event:memory.set", { requestId: reqId });
        const version = t.setState(ns, body.key, body.value, actor);
        if (ns === "memory") t.append("memory_note", { key: body.key, value: body.value, actor, version });
        t.log(actor, "memory.set", { ns, key: body.key, version });
        return ok({ ok: true, duplicate: false, version, status: t.task.status, waitOn: t.task.waitOn });
      }
      if (t.task.status === "DONE" || t.task.status === "FAILED") return ok({ ok: false, error: `TASK_${t.task.status}` });
      if (op === "resume") {
        t.log("console", "event:console.resume", { requestId: reqId });
        t.append("system", { event: "resume", actor, note: body.note ?? null });
        if (t.parked) {
          const parked = t.parked;
          t.parked = null;
          t.wake("decision", parked);
        } else if (!t.wake("resume", { actor })) {
          // nothing to do: the agent re-checks and goes back to sleep on what it was waiting for
          const prev = t.task.waitOn;
          t.claim();
          setTimeout(() => {
            t.append("assistant", { content: "已被手动唤醒；当前仍在等待原条件，继续休眠。", toolCalls: [] });
            t.sleepOn(prev ?? { type: "external" });
          }, STEP);
        }
        return ok({ ok: true, duplicate: false, status: t.task.status, waitOn: t.task.waitOn });
      }
      if (t.meta.domain !== "finance") return err(400, "FINANCE_ONLY");
      const text = String(body.text ?? "").trim();
      if (!text) return err(400, "TEXT_REQUIRED");
      t.log("console", "event:vendor.reply", { requestId: reqId });
      t.append("user", { source: "console", type: "vendor.reply", payload: { from: body.from ?? "闲鱼回收商·老周", text } });
      if (!t.wake("wake", { kind: "vendor", text })) {
        t.touch();
      }
      return ok({ ok: true, duplicate: false, status: t.task.status, waitOn: t.task.waitOn });
    });
  }
  if (method === "GET" && path === "/api/im-messages") {
    return ok([...imOutbox].sort((a, b) => b.createdAt - a.createdAt));
  }
  if (method === "GET" && path === "/api/timers") {
    const taskId = q.get("taskId");
    return ok({ ok: true, clock: clockInfo(), timers: timers.filter((tm) => !taskId || tm.taskId === taskId) });
  }
  if (method === "POST" && path === "/api/clock/advance") {
    const hours = Number(body.hours);
    if (!(hours > 0)) return err(400, "hours must be > 0");
    offsetMs += hours * 3600_000;
    const fired = fireDue();
    return ok({ ok: true, clock: clockInfo(), fired });
  }
  if (method === "POST" && path === "/api/clock/reset") {
    offsetMs = 0;
    return ok({ ok: true, ...clockInfo() });
  }
  if (method === "GET" && (m = path.match(/^\/api\/world\/([a-z]+)$/))) {
    const w = world[m[1]!];
    if (!w) return err(404, "UNKNOWN_DOMAIN");
    return ok({ domain: m[1], effects: w.effects, calls: w.calls.slice(-100) });
  }
  if (method === "POST" && path === "/api/demo/sentry") {
    const rid = reqId ?? body.requestId ?? `sentry-${randomUUID()}`;
    return withIdem(rid, () => ok(demoSentry(rid)));
  }
  if (method === "POST" && path === "/api/demo/finance") {
    const rid = reqId ?? body.requestId ?? `dt-${randomUUID()}`;
    return withIdem(rid, () => ok(demoFinance(rid, body.text)));
  }
  return err(404, "NOT_FOUND");
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "authorization, content-type, x-request-id");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
  const url = new URL(req.url ?? "/", "http://x");
  const send = (r: Res) => {
    res.writeHead(r.status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(r.body));
  };
  if (url.pathname === "/health") return send(ok({ ok: true, fake: true }));
  if (url.pathname.startsWith("/api/") && req.headers.authorization !== `Bearer ${TOKEN}`) return send(err(401, "UNAUTHORIZED"));
  const body = req.method === "POST" ? await readBody(req) : {};
  if (body === null) return send(err(400, "BAD_JSON"));
  const reqId = (req.headers["x-request-id"] as string | undefined) ?? body.requestId;
  try {
    send(await route(req.method ?? "GET", url.pathname, url.searchParams, body, reqId));
  } catch (e) {
    console.error(e);
    send(err(500, String((e as Error)?.message ?? e)));
  }
});
// longer than browsers' idle-socket reuse window, so polling never hits a just-closed keep-alive socket
server.keepAliveTimeout = 65_000;
server.listen(PORT, "127.0.0.1", () => {
  console.log(`[fake-gateway] http://127.0.0.1:${PORT}  token=${TOKEN}  step=${STEP}ms${CHAOS ? "  CHAOS" : ""}`);
});
