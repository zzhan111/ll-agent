import { ToolError, type Vault } from "./vault.js";
import { LOGS, PURCHASE_ORDERS, REPO_FILES, VENDORS } from "./fixtures.js";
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
  handler(args: any, ctx: HandlerCtx): Promise<unknown> | unknown;
}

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
    handler: (a, c) => {
      const prs = c.world.world().filter((e: any) => e.system === "git" && (!a.branch || e.payload.branch === a.branch));
      return { prs: prs.map((e: any) => ({ number: e.payload.number, title: e.payload.title, branch: e.payload.branch, url: e.payload.url })) };
    },
  },
  {
    name: "git_create_pr", domain: "tech", risk: "write", required: ["title", "branch", "diff"],
    handler: (a, c) => {
      c.vault.get("GIT_TOKEN"); // the proxy authenticates; the host never sees the token
      need(c.idempotencyKey, "IDEMPOTENCY_REQUIRED", "git_create_pr needs an Idempotency-Key");
      const n = c.world.db.prepare("SELECT COUNT(*) n FROM world_effects WHERE system='git'").get() as any;
      const number = 100 + n.n + 1;
      const r = c.world.record(c.idempotencyKey!, "git", "pull_request",
        { number, title: a.title, branch: a.branch, body: a.body ?? "", diff: a.diff, url: `https://git.example.internal/acme/shop/pull/${number}` }, c.now);
      return { number: r.payload.number, url: r.payload.url };
    },
  },
];

export const FINANCE_TOOLS: ProxyTool[] = [
  {
    name: "get_purchase_order", domain: "finance", risk: "read", required: ["po_id"],
    handler: (a, c) => {
      c.vault.get("ERP_API_KEY");
      const po = PURCHASE_ORDERS[String(a.po_id)];
      need(po, "NOT_FOUND", `no such purchase order: ${a.po_id}`, 404);
      return po;
    },
  },
  {
    name: "lookup_vendor", domain: "finance", risk: "read", required: ["name"],
    handler: (a) => {
      const v = VENDORS[String(a.name)];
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
    handler: (a, c) => {
      c.vault.get("DINGTALK_APP_SECRET");
      need(c.idempotencyKey, "IDEMPOTENCY_REQUIRED", "dingtalk_send_message needs an Idempotency-Key");
      const r = c.world.record(c.idempotencyKey!, "dingtalk", "message", { to: a.to, text: a.text }, c.now);
      return { message_id: `msg_${r.id}`, to: a.to };
    },
  },
  {
    name: "erp_post_writeoff", domain: "finance", risk: "write", required: ["po_id", "note"],
    handler: (a, c) => {
      c.vault.get("ERP_API_KEY");
      need(c.idempotencyKey, "IDEMPOTENCY_REQUIRED", "erp_post_writeoff needs an Idempotency-Key");
      need(PURCHASE_ORDERS[String(a.po_id)], "NOT_FOUND", `no such purchase order: ${a.po_id}`, 404);
      const r = c.world.record(c.idempotencyKey!, "erp", "writeoff", { po_id: a.po_id, amount_cny: a.amount_cny ?? null, note: a.note }, c.now);
      return { writeoff_id: `wo_${r.id}`, po_id: a.po_id };
    },
  },
];

export const TOOLS_BY_DOMAIN: Record<Domain, ProxyTool[]> = { tech: TECH_TOOLS, finance: FINANCE_TOOLS };

/** Tags that must never exist in the finance domain (code-exec / shell sandboxes). */
export const FINANCE_FORBIDDEN_TAGS = ["exec", "shell", "code"];
