import {
  createGatewayRuntime,
  GatewayDb,
  signDingTalkPayload,
  signSentryPayload,
  signWeComPayload,
  type GatewayConfig,
} from "../src/index.js";

export const TOKENS = {
  internal: "int-tok",
  console: "con-tok",
  secret: "appr-secret",
  admin: "adm-tok",
  sentryWebhook: "sentry-webhook-sec",
  dingtalkCallback: "dingtalk-callback-sec",
  wecomCallback: "wecom-callback-sec",
};
export const URLS = {
  tech: "http://host-tech", finance: "http://host-finance", timer: "http://timer",
  proxyTech: "http://proxy-tech", proxyFinance: "http://proxy-finance",
};

export interface Call { method: string; url: string; path: string; headers: Record<string, string>; body: any }

/** A fake domain host that mimics the kernel's create/deliver/decision semantics. */
export class FakeHost {
  tasks = new Map<string, { template: string; title?: string; events: any[] }>();
  outbox = new Map<string, string>(); // outboxId -> status
  mode: "ok" | "500" | "throw" = "ok";
  gate: Promise<void> | null = null;
  constructor(readonly domain: "tech" | "finance") {}

  async handle(method: string, path: string, body: any): Promise<Response> {
    if (this.mode === "throw") throw new TypeError("fetch failed: ECONNREFUSED");
    if (this.mode === "500") return json({ ok: false, error: "boom" }, 500);
    if (this.gate) await this.gate;
    if (method === "GET" && path === "/tasks")
      return json({ tasks: [...this.tasks.entries()].map(([taskId, t], i) => ({ taskId, domain: this.domain, template: t.template, title: t.title, status: "SLEEPING", updatedAt: i })) });
    let m = path.match(/^\/tasks\/([^/]+)$/);
    if (method === "GET" && m) {
      const t = this.tasks.get(decodeURIComponent(m[1]!));
      return t ? json({ meta: { taskId: m[1] }, transcript: t.events }) : json({ error: "not found" }, 404);
    }
    m = path.match(/^\/tasks\/([^/]+)\/events$/);
    if (method === "POST" && m) {
      const id = decodeURIComponent(m[1]!);
      let t = this.tasks.get(id);
      if (!t) {
        if (!body.create) return json({ ok: false, error: "TASK_NOT_FOUND" }, 404);
        t = { template: body.create.template, title: body.create.title, events: [] };
        this.tasks.set(id, t);
      }
      if (t.events.some((e) => e.requestId === body.requestId)) return json({ ok: true, duplicate: true, status: "SLEEPING", waitOn: null });
      t.events.push(body);
      if (body.type === "outbox.decision") {
        const cur = this.outbox.get(body.payload.outboxId) ?? "PENDING";
        if (cur !== "PENDING") return json({ ok: false, duplicate: false, error: `OUTBOX_ALREADY_${cur}` });
        this.outbox.set(body.payload.outboxId, body.payload.decision);
        return json({ ok: true, duplicate: false, outboxId: body.payload.outboxId, status: body.payload.decision === "APPROVED" ? "RUNNING" : "SLEEPING", waitOn: null });
      }
      return json({ ok: true, duplicate: false, status: "SLEEPING", waitOn: { type: "approval" } });
    }
    return json({ error: "no route" }, 404);
  }
}

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function setup(over: Partial<GatewayConfig> = {}) {
  const db = new GatewayDb(":memory:");
  const hosts = { tech: new FakeHost("tech"), finance: new FakeHost("finance") };
  const calls: Call[] = [];
  /** `${taskId}/${sha}` -> what proxy-tech's sandbox_jobs would report */
  const sandbox = new Map<string, { changedFiles: string[]; checks: { summary: string; rounds: number }; baseSha: string; baseBranch?: string }>();
  const timer = { down: false, clock: { ok: true, now: 1_700_000_000_000, realNow: 1_699_000_000_000, offsetMs: 3_600_000 } };
  let t = Date.now();
  const clock = { now: () => t, advance: (ms: number) => (t += ms) };
  const fakeFetch = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: String(input), path: url.pathname + url.search, headers, body });
    const origin = url.origin;
    if (origin === URLS.tech) return hosts.tech.handle(method, url.pathname, body);
    if (origin === URLS.finance) return hosts.finance.handle(method, url.pathname, body);
    if (origin === URLS.timer) {
      if (timer.down) throw new TypeError("fetch failed");
      if (url.pathname === "/clock") return json(timer.clock);
      if (url.pathname === "/timers") return json({ ok: true, clock: timer.clock, timers: [{ timerId: "tm1", taskId: url.searchParams.get("taskId") }] });
      if (url.pathname === "/admin/advance") return json({ ok: true, clock: timer.clock, fired: [], got: body });
      if (url.pathname === "/admin/clock/reset") return json({ ok: true, now: 1, offsetMs: 0 });
    }
    if ((origin === URLS.proxyTech || origin === URLS.proxyFinance) && url.pathname.startsWith("/v1/_sandbox/")) {
      if (headers.authorization !== `Bearer ${TOKENS.admin}`) return json({ ok: false }, 401);
      const [, , , taskId, sha] = url.pathname.split("/");
      const ev = sandbox.get(`${decodeURIComponent(taskId!)}/${decodeURIComponent(sha!)}`);
      return ev ? json({ ok: true, ...ev }) : json({ ok: false }, 404);
    }
    if (origin === URLS.proxyTech || origin === URLS.proxyFinance)
      return headers.authorization === `Bearer ${TOKENS.admin}` ? json({ domain: origin === URLS.proxyTech ? "tech" : "finance", effects: [], calls: [] }) : json({ ok: false }, 401);
    throw new TypeError(`unexpected fetch ${input}`);
  }) as typeof fetch;

  const runtime = createGatewayRuntime({
    db,
    hosts: { tech: { url: URLS.tech }, finance: { url: URLS.finance + "/" } },
    fetch: fakeFetch,
    internalToken: TOKENS.internal,
    consoleToken: TOKENS.console,
    approvalSecret: TOKENS.secret,
    timerUrl: URLS.timer,
    proxyUrls: { tech: URLS.proxyTech, finance: URLS.proxyFinance },
    adminToken: TOKENS.admin,
    externalSecrets: {
      sentry: TOKENS.sentryWebhook,
      dingtalk: TOKENS.dingtalkCallback,
      wecom: TOKENS.wecomCallback,
    },
    approvers: { tech: ["manager-1", "lisi"], finance: ["manager-1", "lisi"] },
    clock: () => (t += 1),
    ...over,
  });
  const app = runtime.app;

  const signHeaders = (path: string, raw: string): Record<string, string> => {
    if (path.startsWith("/webhooks/sentry")) return signSentryPayload(TOKENS.sentryWebhook, raw, Math.floor(t / 1000));
    if (path.startsWith("/im/dingtalk/")) return signDingTalkPayload(TOKENS.dingtalkCallback, raw, t);
    if (path.startsWith("/im/wecom/")) return signWeComPayload(TOKENS.wecomCallback, raw, Math.floor(t / 1000), "nonce-1");
    return {};
  };

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const raw = JSON.stringify(body);
    return app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...signHeaders(path, raw), ...headers },
      body: raw,
    });
  };
  const internal = (path: string, body: unknown) => post(path, body, { authorization: `Bearer ${TOKENS.internal}` });
  const api = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    body === undefined
      ? app.request(path, { headers: { authorization: `Bearer ${TOKENS.console}`, ...headers } })
      : post(path, body, { authorization: `Bearer ${TOKENS.console}`, ...headers });
  const hostEvents = (domain?: "tech" | "finance") =>
    calls.filter((c) => c.method === "POST" && /\/tasks\/[^/]+\/events$/.test(c.path) && (!domain || c.url.startsWith(URLS[domain])));

  /** Push an approval the way a host would. */
  const pushApproval = (o: { domain?: "tech" | "finance"; taskId?: string; outboxId?: string; tool?: string; args?: unknown } = {}) => {
    const domain = o.domain ?? "finance";
    const taskId = o.taskId ?? "ap-0123456789";
    hosts[domain].tasks.set(taskId, hosts[domain].tasks.get(taskId) ?? { template: "ap-reconciler", events: [] });
    return internal("/internal/approvals", {
      domain, taskId,
      outbox: {
        id: o.outboxId ?? "ob-1", callId: "c1", tool: o.tool ?? "send_vendor_email",
        args: o.args ?? { to: "vendor@xianyu.example", subject: "PO-2026-0417 差额 320 元", amounts: [1600, 1280] },
        summary: "向供应商发送差额核对邮件", status: "PENDING", cardRef: null, notifiedAt: null, decidedBy: null, decisionNote: null,
        decisionProof: null, decidedAt: null, idempotencyKey: "k1", createdAt: 1,
      },
    });
  };

  return { app, runtime, db, hosts, calls, timer, clock, post, internal, api, hostEvents, pushApproval, sandbox };
}
