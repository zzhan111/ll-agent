import type { DingTalkOutboundSender } from "./dingtalk-outbound.js";
import { createFixtureFinanceLedger, type FinanceLedger } from "./finance-ledger.js";
import { createFixtureGiteeAdapter, type GiteeAdapter } from "./gitee.js";
import { ToolError, type Vault } from "./vault.js";
import { LOGS, REPO_FILES } from "./fixtures.js";
import { SandboxRunner } from "./sandbox.js";
import type { ProxyDb } from "./world.js";

export type Domain = "tech" | "finance";

export interface HandlerCtx {
  domain: Domain;
  vault: Vault;
  world: ProxyDb;
  now: number;
  taskId: string;
  idempotencyKey: string | null;
  timers?: TimerClient;
  sandbox?: SandboxRunner;
  gitee?: GiteeAdapter;
  financeLedger?: FinanceLedger;
  dingtalkSender?: DingTalkOutboundSender;
}

export interface TimerClient {
  set(t: { timerId: string; taskId: string; domain: string; delayMs: number; payload?: unknown }): Promise<unknown>;
  cancel?(timerId: string): Promise<unknown>;
}

export interface ProxyTool {
  name: string;
  domain: Domain;
  risk: "read" | "write";
  /** Names of required string args; anything else is passed through. */
  required: string[];
  tags?: string[];
  /**
   * The handler dedupes concurrent/retried calls on the Idempotency-Key itself (sandbox_jobs), so the proxy
   * hands an IN_FLIGHT key straight to it instead of answering 409 until the in-flight timeout passes.
   */
  reentrant?: boolean;
  handler(args: any, ctx: HandlerCtx): Promise<unknown> | unknown;
}

/** One runner per proxy DB, so its in-process dedupe map is shared across requests. */
const defaultRunners = new WeakMap<ProxyDb, SandboxRunner>();

/**
 * Wraps a live external write. A key whose effect is recorded replays it without calling out; a key whose
 * earlier attempt died mid-call answers 409 OUTCOME_UNKNOWN (verify with a read tool), never a second send.
 */
async function externalOnce<T>(c: HandlerCtx, fromEffect: (payload: any, id: number) => T, call: () => Promise<T>): Promise<T> {
  const key = c.idempotencyKey!;
  const g = c.world.beginExternal(key, c.now);
  if (g.kind === "done") return fromEffect(g.effect.payload, g.effect.id);
  if (g.kind === "unknown")
    throw new ToolError("OUTCOME_UNKNOWN", "an earlier attempt with this key may have reached the external system; verify before retrying", 409);
  try {
    return await call();
  } catch (e) {
    // Only a definitive 4xx refusal with no prior remote write — or a strictly read-only pre-write check
    // (preWrite: true, keepIntent: false) — proves nothing happened outside; any write-stage 5xx/timeout or
    // post-write error (keepIntent: true) keeps the intent (OUTCOME_UNKNOWN) (G5-S4).
    if (e instanceof ToolError && !e.keepIntent && ((e.status >= 400 && e.status < 500) || e.preWrite)) {
      c.world.abandonExternal(key);
    }
    throw e;
  }
}

const positiveInt = (v: unknown, name: string): number => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new ToolError("BAD_ARGS", `${name} must be a positive integer`, 400);
  return n;
};
const MERGE_METHODS = ["merge", "squash", "rebase"];

const need = (cond: unknown, code: string, msg: string, status = 400) => {
  if (!cond) throw new ToolError(code, msg, status);
};

export const TECH_TOOLS: ProxyTool[] = [
  {
    name: "repo_search", domain: "tech", risk: "read", required: ["query"],
    handler: (a) => {
      const q = String(a.query).toLowerCase();
      const hits: { path: string; line: number; text: string }[] = [];
      for (const [path, body] of Object.entries(REPO_FILES))
        body.split("\n").forEach((text, i) => { if (text.toLowerCase().includes(q)) hits.push({ path, line: i + 1, text }); });
      return { hits };
    },
  },
  {
    name: "read_file", domain: "tech", risk: "read", required: ["path"],
    handler: (a) => {
      const body = REPO_FILES[String(a.path)];
      need(body !== undefined, "NOT_FOUND", `no such file: ${a.path}`, 404);
      return { path: a.path, content: body };
    },
  },
  {
    name: "fetch_logs", domain: "tech", risk: "read", required: ["service"],
    handler: (a, c) => {
      c.vault.get("SENTRY_TOKEN");
      const lines = LOGS[String(a.service)];
      need(lines, "NOT_FOUND", `unknown service: ${a.service}`, 404);
      return { service: a.service, lines };
    },
  },
  {
    // Read-only verification tool: what the agent uses after an INTERRUPTED write ("did it actually happen?").
    name: "git_list_prs", domain: "tech", risk: "read", required: [],
    handler: async (a, c) => {
      const gitee = c.gitee ?? createFixtureGiteeAdapter();
      const token = c.gitee ? c.vault.get("GIT_TOKEN") : undefined;
      return gitee.listPullRequests({ branch: a.branch, token, world: c.world });
    },
  },
  {
    name: "sandbox_run_blueprint", domain: "tech", risk: "read", tags: ["exec", "code"], required: ["task_prompt", "owned_paths"], reentrant: true,
    handler: async (a, c) => {
      need(c.idempotencyKey, "IDEMPOTENCY_REQUIRED", "sandbox_run_blueprint needs an Idempotency-Key");
      need(Array.isArray(a.owned_paths) && a.owned_paths.length > 0, "BAD_ARGS", "owned_paths must be a non-empty array");
      let runner = c.sandbox ?? defaultRunners.get(c.world);
      if (!runner) defaultRunners.set(c.world, (runner = new SandboxRunner({ db: c.world })));
      return runner.runBlueprint({
        taskId: c.taskId,
        idemKey: c.idempotencyKey!,
        taskPrompt: String(a.task_prompt),
        ownedPaths: a.owned_paths.map(String),
        baseRef: a.base_ref ? String(a.base_ref) : undefined,
        checks: Array.isArray(a.checks) ? a.checks.map(String) : undefined,
      });
    },
  },
  {
    name: "git_create_pr", domain: "tech", risk: "write", required: ["title", "branch", "diff"],
    handler: async (a, c) => {
      const token = c.vault.get("GIT_TOKEN"); // the proxy authenticates; the host never sees the token
      need(c.idempotencyKey, "IDEMPOTENCY_REQUIRED", "git_create_pr needs an Idempotency-Key");
      need(a.base === undefined || a.base === null || typeof a.base === "string", "BAD_ARGS", "base must be a branch name string");
      const gitee = c.gitee ?? createFixtureGiteeAdapter();
      const create = () => gitee.createPullRequest({
        title: String(a.title),
        branch: String(a.branch),
        base: a.base ? String(a.base) : undefined,
        body: a.body ? String(a.body) : "",
        diff: String(a.diff),
        // "" is an invalid SHA (400 in live mode), not "omitted" (G3-S1).
        candidateSha: a.candidateSha !== undefined && a.candidateSha !== null ? String(a.candidateSha) : undefined,
        taskId: c.taskId,
        idemKey: c.idempotencyKey!,
        now: c.now,
        token,
        world: c.world,
      });
      if (!c.gitee) return create();
      return externalOnce(c, (p) => ({ number: p.number, url: p.url, candidateSha: p.candidateSha, headSha: p.headSha, headShaMatches: p.headShaMatches }), create);
    },
  },
  {
    name: "git_merge_pr", domain: "tech", risk: "write", required: ["pr_number", "candidateSha"],
    handler: async (a, c) => {
      const token = c.vault.get("GIT_TOKEN");
      need(c.idempotencyKey, "IDEMPOTENCY_REQUIRED", "git_merge_pr needs an Idempotency-Key");
      const prNumber = positiveInt(a.pr_number, "pr_number");
      const mergeMethod = a.merge_method ? String(a.merge_method) : undefined;
      need(!mergeMethod || MERGE_METHODS.includes(mergeMethod), "BAD_ARGS", `merge_method must be one of ${MERGE_METHODS.join("|")}`);
      const gitee = c.gitee ?? createFixtureGiteeAdapter();
      const merge = () => gitee.mergePullRequest({
        prNumber,
        candidateSha: String(a.candidateSha),
        mergeMethod,
        taskId: c.taskId,
        idemKey: c.idempotencyKey!,
        now: c.now,
        token,
        world: c.world,
      });
      if (!c.gitee) return merge();
      return externalOnce(c, (p) => ({ merged: true, prNumber: p.prNumber, candidateSha: p.candidateSha }), merge);
    },
  },
];

export const FINANCE_TOOLS: ProxyTool[] = [
  {
    name: "get_purchase_order", domain: "finance", risk: "read", required: ["po_id"],
    handler: (a, c) => {
      if (!c.financeLedger) c.vault.get("ERP_API_KEY"); // the local CSV ledger needs no ERP credential
      const ledger = c.financeLedger ?? createFixtureFinanceLedger();
      const po = ledger.getPurchaseOrder(String(a.po_id));
      need(po, "NOT_FOUND", `no such purchase order: ${a.po_id}`, 404);
      return po;
    },
  },
  {
    name: "lookup_vendor", domain: "finance", risk: "read", required: ["name"],
    handler: (a, c) => {
      const ledger = c.financeLedger ?? createFixtureFinanceLedger();
      const v = ledger.lookupVendor(String(a.name));
      need(v, "NOT_FOUND", `no such vendor: ${a.name}`, 404);
      return v;
    },
  },
  {
    name: "list_sent_messages", domain: "finance", risk: "read", required: [],
    handler: (a, c) => {
      const m = c.world.world().filter((e: any) => e.system === "dingtalk" && (!a.to || e.payload.to === a.to));
      return { messages: m.map((e: any) => ({ message_id: `msg_${e.id}`, to: e.payload.to, text: e.payload.text })) };
    },
  },
  {
    name: "timer_cancel", domain: "finance", risk: "read", required: ["timer_id"],
    handler: async (a, c) => {
      need(c.timers?.cancel, "NO_TIMER_SERVICE", "timer service not configured", 503);
      await c.timers!.cancel!(String(a.timer_id));
      return { cancelled: a.timer_id };
    },
  },
  {
    name: "timer_set", domain: "finance", risk: "read", required: ["delay_hours"],
    handler: async (a, c) => {
      need(c.timers, "NO_TIMER_SERVICE", "timer service not configured", 503);
      need(c.idempotencyKey, "IDEMPOTENCY_REQUIRED", "timer_set needs an Idempotency-Key");
      const hours = Number(a.delay_hours);
      need(hours > 0 && hours <= 24 * 30, "BAD_ARGS", "delay_hours must be in (0, 720]");
      // timerId == idempotency key: registering twice never arms two timers
      await c.timers!.set({
        timerId: c.idempotencyKey!, taskId: c.taskId, domain: c.domain, delayMs: hours * 3600_000,
        payload: { reason: a.reason ?? "no reply" },
      });
      return { timerId: c.idempotencyKey, delay_hours: hours };
    },
  },
  {
    name: "dingtalk_send_message", domain: "finance", risk: "write", required: ["to", "text"],
    handler: async (a, c) => {
      const appSecret = c.vault.get("DINGTALK_APP_SECRET");
      need(c.idempotencyKey, "IDEMPOTENCY_REQUIRED", "dingtalk_send_message needs an Idempotency-Key");
      const send = async () => {
        let externalId: string | undefined;
        if (c.dingtalkSender) {
          const appKey = c.vault.get("DINGTALK_APP_KEY");
          const sent = await c.dingtalkSender.send({ to: String(a.to), text: String(a.text), appKey, appSecret });
          externalId = sent.messageId;
        }
        const r = c.world.record(
          c.idempotencyKey!,
          "dingtalk",
          "message",
          { to: a.to, text: a.text, ...(externalId ? { externalId } : {}) },
          c.now,
        );
        return { message_id: externalId ?? `msg_${r.id}`, to: a.to };
      };
      if (!c.dingtalkSender) return send();
      return externalOnce(c, (p, id) => ({ message_id: p.externalId ?? `msg_${id}`, to: p.to }), send);
    },
  },
  {
    name: "erp_post_writeoff", domain: "finance", risk: "write", required: ["po_id", "note"],
    handler: (a, c) => {
      c.vault.get("ERP_API_KEY");
      need(c.idempotencyKey, "IDEMPOTENCY_REQUIRED", "erp_post_writeoff needs an Idempotency-Key");
      const ledger = c.financeLedger ?? createFixtureFinanceLedger();
      need(ledger.getPurchaseOrder(String(a.po_id)), "NOT_FOUND", `no such purchase order: ${a.po_id}`, 404);
      const r = c.world.record(c.idempotencyKey!, "erp", "writeoff", { po_id: a.po_id, amount_cny: a.amount_cny ?? null, note: a.note }, c.now);
      return { writeoff_id: `wo_${r.id}`, po_id: a.po_id };
    },
  },
];

export const TOOLS_BY_DOMAIN: Record<Domain, ProxyTool[]> = { tech: TECH_TOOLS, finance: FINANCE_TOOLS };

/** Tags that must never exist in the finance domain (code-exec / shell sandboxes). */
export const FINANCE_FORBIDDEN_TAGS = ["exec", "shell", "code"];
