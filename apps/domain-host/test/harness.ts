import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { approvalProof } from "@ll/durable-kernel";
import { createProxyApp, ProxyDb } from "@ll/tool-proxy";
import { createTimerApp, TimerService } from "@ll/timer-service";
import { createHost, type Domain, type HostConfig } from "../src/index.js";

export const SECRET = "test-approval-secret";
export const INTERNAL = "internal-tok";
export const HOST_TOKEN = "host-tok";
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); });

type Handler = (req: Request) => Response | Promise<Response>;
export function network(routes: Record<string, Handler>): typeof fetch {
  return (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const origin = new URL(req.url).origin;
    const h = routes[origin];
    if (!h) throw new Error(`no route for ${origin}`);
    return h(req);
  }) as typeof fetch;
}

export interface Stack {
  host: ReturnType<typeof createHost>;
  proxyDb: ProxyDb;
  timer: TimerService;
  approvals: Map<string, { domain: string; taskId: string; outbox: any }>;
  pushes: number;
  call: (path: string, init?: { method?: string; json?: unknown; token?: string }) => Promise<{ status: number; body: any }>;
  event: (taskId: string, type: string, payload: any, extra?: Partial<{ requestId: string; source: string; create: any }>) => Promise<{ status: number; body: any }>;
  decide: (outboxId: string, decision: "APPROVED" | "REJECTED", o?: { note?: string; resume?: boolean; proof?: string | null; requestId?: string }) => Promise<{ status: number; body: any }>;
  snap: (taskId: string) => Promise<any>;
  pendingOutbox: (taskId: string) => Promise<any[]>;
  dataDir: string;
}

let seq = 0;
/** host + tool-proxy + timer-service wired in-process; the gateway is a stub that only records card pushes. */
export function stack(domain: Domain, over: Partial<HostConfig> = {}): Stack {
  const dataDir = mkdtempSync(join(tmpdir(), "host-"));
  dirs.push(dataDir);
  const proxyDb = new ProxyDb(":memory:");
  const approvals = new Map<string, any>();
  const s: Partial<Stack> = { approvals, pushes: 0, dataDir };

  const fetchRef: { f?: typeof fetch } = {};
  const nf: typeof fetch = ((...a: any[]) => (fetchRef.f as any)(...a)) as any;

  const timer = new TimerService({
    dbPath: ":memory:",
    async deliver(ev) {
      const r = await nf(`http://host${ev.taskId ? "" : ""}/tasks/${ev.taskId}/events`, {
        method: "POST", headers: { authorization: `Bearer ${INTERNAL}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId: ev.requestId, source: ev.source, type: ev.type, payload: ev.payload }),
      });
      if (!r.ok) throw new Error(`host ${r.status}`);
    },
  });
  const timerApp = createTimerApp(timer, { token: INTERNAL });
  const timerFetch = (path: string, init: RequestInit = {}) =>
    timerApp.request(path, { ...init, headers: { authorization: `Bearer ${INTERNAL}`, "content-type": "application/json", ...(init.headers as any) } });

  const proxyApp = createProxyApp({
    domain, db: proxyDb, approvalSecret: SECRET, adminToken: "adm",
    callers: { [HOST_TOKEN]: { name: `host-${domain}` } },
    timers: {
      async set(t) { const r = await timerFetch("/timers", { method: "POST", body: JSON.stringify(t) }); if (!r.ok) throw new Error("timer " + r.status); return r.json(); },
      async cancel(id) { const r = await timerFetch(`/timers/${encodeURIComponent(id)}`, { method: "DELETE" }); return r.json(); },
    },
  });

  const host = createHost({
    domain, dataDir, proxyUrl: "http://proxy", hostToken: HOST_TOKEN, internalToken: INTERNAL, gatewayUrl: "http://gateway",
    fetch: nf, sleep: async () => {}, ...over,
  });

  fetchRef.f = network({
    "http://proxy": (r) => proxyApp.fetch(r),
    "http://host": (r) => host.app.fetch(r),
    "http://gateway": async (r) => {
      const b: any = await r.json();
      approvals.set(b.outbox.id, b);
      s.pushes!++;
      return Response.json({ ok: true, cardRef: `card-${b.outbox.id}` });
    },
  });

  s.host = host; s.proxyDb = proxyDb; s.timer = timer;
  const hostCall = async (path: string, init: { method?: string; json?: unknown; token?: string } = {}) => {
    const r = await host.app.request(path, {
      method: init.method ?? (init.json !== undefined ? "POST" : "GET"),
      headers: { authorization: `Bearer ${init.token ?? INTERNAL}`, "content-type": "application/json" },
      body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  s.call = hostCall;
  s.event = (taskId, type, payload, extra = {}) =>
    hostCall(`/tasks/${taskId}/events`, { json: { requestId: extra.requestId ?? `req-${++seq}`, source: extra.source ?? "test", type, payload, create: extra.create } });
  s.snap = async (taskId) => (await hostCall(`/tasks/${taskId}`)).body;
  s.pendingOutbox = async (taskId) => (await s.snap!(taskId)).outbox.filter((o: any) => o.status === "PENDING");
  s.decide = async (outboxId, decision, o = {}) => {
    const a = approvals.get(outboxId)!;
    const proof = o.proof !== undefined ? o.proof
      : decision === "APPROVED" ? approvalProof(SECRET, { domain: a.domain, taskId: a.taskId, outboxId, tool: a.outbox.tool, args: a.outbox.args }) : undefined;
    return s.event!(a.taskId, "outbox.decision", { outboxId, decision, actor: "zhang", note: o.note, resume: o.resume, proof }, { requestId: o.requestId, source: "console" });
  };
  return s as Stack;
}

export const SENTRY = { event_id: "evt-1", title: "TypeError: Cannot read properties of undefined (reading 'discount')", service: "order-api", level: "error" };
export const FIN_TEXT = "闲鱼回收订单截图文本：二手办公椅 x4 实付 1600 元；采购单 PO-2026-0417 金额 1280 元，比采购单多出 320 元";
