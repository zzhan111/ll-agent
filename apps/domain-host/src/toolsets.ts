import { ToolRegistry, type ToolContext, type ToolDef } from "@ll/durable-kernel";

export interface ProxyClientCfg {
  proxyUrl: string;
  hostToken: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

type Meta = Pick<ToolDef, "name" | "description" | "parameters" | "replay" | "risk" | "summarize" | "tags">;

/** A tool whose implementation is "call the Tool Proxy". No secrets, no business logic here. */
export function proxyTool(cfg: ProxyClientCfg, meta: Meta): ToolDef {
  const f = cfg.fetch ?? fetch;
  const sleep = cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  return {
    ...meta,
    async execute(args: unknown, ctx: ToolContext) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.hostToken}`,
        "x-task-id": ctx.taskId,
        "idempotency-key": ctx.idempotencyKey,
      };
      if (ctx.outboxId && ctx.approvalProof) {
        headers["x-outbox-id"] = ctx.outboxId;
        headers["x-approval-proof"] = ctx.approvalProof;
      }
      const maxRetries = 5;
      const backoffMs = (attempt: number, res?: Response) => {
        const retryAfter = Number(res?.headers?.get?.("retry-after"));
        const headerMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0;
        return Math.min(Math.max(headerMs, 500 * 2 ** attempt), 10_000);
      };
      for (let attempt = 0; ; attempt++) {
        let res: Response;
        try {
          res = await f(`${cfg.proxyUrl}/v1/tools/${meta.name}`, { method: "POST", headers, body: JSON.stringify({ args }) });
        } catch (err) {
          if (meta.replay === "safe" && attempt < maxRetries) {
            await sleep(backoffMs(attempt));
            continue;
          }
          throw err;
        }
        const body: any = await res.json().catch(() => ({}));
        if (res.ok && body.ok) return body.result;
        const code = body?.error?.code;
        // Another attempt with the same key is still running: wait and re-ask (the proxy replays the stored answer).
        // Other 409s (HEAD_SHA_MISMATCH, OUTCOME_UNKNOWN, PR_NOT_OPEN) are final answers, not retried.
        if (res.status === 409 && code === "IN_FLIGHT" && attempt < maxRetries) { await sleep(200 * (attempt + 1)); continue; }
        // Only replay:"safe" tools may retry transient sandbox/proxy failures with the same Idempotency-Key.
        // Never retry write tools blindly, and never retry terminal 429s (CHECK_FUSE_TRIPPED) or terminal 502s (SANDBOX_FAILED/SANDBOX_BAD_OUTPUT).
        const transient =
          meta.replay === "safe" &&
          attempt < maxRetries &&
          ((res.status === 429 && code === "SANDBOX_BUSY") ||
            ((res.status === 502 || res.status === 504) && (body?.error?.retryable === true || code === "SANDBOX_HOST_ERROR" || !code)));
        if (transient) {
          await sleep(backoffMs(attempt, res));
          continue;
        }
        const e = body?.error;
        throw new Error(e ? `${e.code}: ${e.message}` : `proxy HTTP ${res.status}`);
      }
    },
  };
}

const str = (description: string) => ({ type: "string", description });

export function techTools(cfg: ProxyClientCfg): ToolDef[] {
  const t = (m: Meta) => proxyTool(cfg, m);
  return [
    t({ name: "repo_search", description: "在代码仓库中按关键字搜索（只读）", replay: "safe", risk: "read",
      parameters: { type: "object", properties: { query: str("关键字") }, required: ["query"] } }),
    t({ name: "read_file", description: "读取仓库文件内容（只读）", replay: "safe", risk: "read",
      parameters: { type: "object", properties: { path: str("文件路径") }, required: ["path"] } }),
    t({ name: "fetch_logs", description: "拉取某服务的近期日志（只读）", replay: "safe", risk: "read",
      parameters: { type: "object", properties: { service: str("服务名，如 order-api") }, required: ["service"] } }),
    t({ name: "git_list_prs", description: "列出已存在的 PR（只读）。写操作被中断后，用它核查是否真的已经生效。", replay: "safe", risk: "read",
      parameters: { type: "object", properties: { branch: str("可选：按分支过滤") } } }),
    t({ name: "sandbox_run_blueprint", description: "在无密钥隔离沙箱中运行编码蓝图并执行本地增量检查，产出 candidateSha（只读副作用，按 Idempotency-Key 自动重连）。", replay: "safe", risk: "read", tags: ["exec", "code"],
      parameters: {
        type: "object",
        properties: {
          task_prompt: str("编码任务与上下文"),
          owned_paths: { type: "array", items: { type: "string" }, description: "允许修改的文件路径/通配符白名单" },
          base_ref: str("可选：基准分支名（Gitee live 模式下仅接受裸分支名，不接受 SHA、tag 或 refs/、origin/、tags/、heads/、remotes/ 前缀；应与 git_create_pr 的目标 base 一致；省略则沿用本地检出分支的远端最新提交）"),
          checks: { type: "array", items: { type: "string" }, description: "可选：要跑的本地检查，如 typecheck、test" },
        },
        required: ["task_prompt", "owned_paths"],
      } }),
    t({ name: "git_create_pr", description: "创建 Pull Request（写操作，需要人工审批后才会真正执行）", replay: "unsafe", risk: "write",
      summarize: (a: any) => `提交 PR「${a.title}」（分支 ${a.branch} -> ${a.base ?? "master"}，diff ${String(a.diff ?? "").split("\n").length} 行）`,
      parameters: { type: "object", properties: { title: str("PR 标题"), branch: str("分支名（live 模式下须带 ll/ 前缀）"), base: str("可选：目标分支，默认 master"), body: str("PR 描述"), diff: str("unified diff"), candidateSha: str("沙箱产物完整 40/64 位小写 SHA（sandbox_run_blueprint 返回的 candidateSha；启用沙箱的 Gitee live 模式下必填）") }, required: ["title", "branch", "diff"] } }),
    t({ name: "git_merge_pr", description: "合并已审批的 Pull Request（写操作，合并前强校验 head SHA 未被篡改）", replay: "unsafe", risk: "write",
      summarize: (a: any) => `合并 PR #${a.pr_number}（SHA ${String(a.candidateSha ?? "").slice(0, 8)}）`,
      parameters: { type: "object", properties: { pr_number: { type: "integer", minimum: 1, description: "PR 编号" }, candidateSha: str("审批通过时的 head SHA"), merge_method: { type: "string", enum: ["merge", "squash", "rebase"], description: "可选：合并方式" } }, required: ["pr_number", "candidateSha"] } }),
  ];
}

export function financeTools(cfg: ProxyClientCfg): ToolDef[] {
  const t = (m: Meta) => proxyTool(cfg, m);
  const caseState: ToolDef = {
    name: "update_case_state",
    description: "更新本案件的业务状态（本地状态，无外部副作用）。例如推进到 PENDING_BOOKING（待入账）并写入证据链。",
    replay: "safe", risk: "read",
    parameters: { type: "object", properties: { status: str("案件状态"), evidence: { type: "array", items: { type: "string" }, description: "证据链" }, note: str("备注") }, required: ["status"] },
    execute: (args: any, ctx) => { ctx.setBusiness("case", { ...args, updatedFromCall: ctx.callId }); return { ok: true, status: args.status }; },
  };
  return [
    t({ name: "get_purchase_order", description: "按采购单号查询 ERP 采购单（只读）", replay: "safe", risk: "read",
      parameters: { type: "object", properties: { po_id: str("采购单号，如 PO-2026-0417") }, required: ["po_id"] } }),
    t({ name: "lookup_vendor", description: "查询供应商联系方式与钉钉 ID（只读）", replay: "safe", risk: "read",
      parameters: { type: "object", properties: { name: str("供应商名称") }, required: ["name"] } }),
    t({ name: "list_sent_messages", description: "列出已发出的钉钉消息（只读）。写操作被中断后用来核查是否已发出。", replay: "safe", risk: "read",
      parameters: { type: "object", properties: { to: str("可选：收件人") } } }),
    t({ name: "timer_set", description: "注册一个外部定时器，到点后会唤醒本任务（幂等）。", replay: "safe", risk: "read",
      parameters: { type: "object", properties: { delay_hours: { type: "number", description: "多少小时后唤醒" }, reason: str("原因") }, required: ["delay_hours"] } }),
    t({ name: "timer_cancel", description: "取消一个已注册的定时器（幂等）。", replay: "safe", risk: "read",
      parameters: { type: "object", properties: { timer_id: str("timer_set 返回的 timerId") }, required: ["timer_id"] } }),
    caseState,
    t({ name: "dingtalk_send_message", description: "向外部联系人发送钉钉消息（对外写操作，需要人工审批）", replay: "unsafe", risk: "write",
      summarize: (a: any) => `发送钉钉消息给 ${a.to}：${String(a.text).slice(0, 120)}`,
      parameters: { type: "object", properties: { to: str("收件人钉钉 ID"), text: str("消息正文") }, required: ["to", "text"] } }),
    t({ name: "erp_post_writeoff", description: "在 ERP 中过账核销（写操作，需要人工审批）", replay: "unsafe", risk: "write",
      summarize: (a: any) => `ERP 核销 ${a.po_id}：${a.note}`,
      parameters: { type: "object", properties: { po_id: str("采购单号"), amount_cny: { type: "number" }, note: str("核销说明") }, required: ["po_id", "note"] } }),
  ];
}

/** Finance must never get a code-execution / shell sandbox: enforced at registry construction. */
export const FINANCE_FORBIDDEN_TAGS = ["exec", "shell", "code"];

export function buildRegistry(domain: "tech" | "finance", cfg: ProxyClientCfg): ToolRegistry {
  return domain === "tech"
    ? ToolRegistry.create(techTools(cfg))
    : ToolRegistry.create(financeTools(cfg), { forbidTags: FINANCE_FORBIDDEN_TAGS });
}
