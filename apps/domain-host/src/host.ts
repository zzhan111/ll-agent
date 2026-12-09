import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  Kernel, readTaskSummary, taskPath,
  type AgentModel, type ApprovalNotifier, type InboundEvent, type ToolRegistry,
} from "@ll/durable-kernel";
import { buildRegistry, type ProxyClientCfg } from "./toolsets.js";
import { TEMPLATES, type TemplateId } from "./templates.js";
import { createMockModel } from "./llm/mock.js";

export type Domain = "tech" | "finance";

export interface HostConfig {
  domain: Domain;
  dataDir: string;
  proxyUrl: string;
  hostToken: string;
  internalToken: string;
  gatewayUrl: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Build the model for a task. Defaults to the deterministic mock. */
  modelFor?: (template: TemplateId, registry: ToolRegistry) => AgentModel;
  restartLimit?: number;
  maxTurns?: number;
  clock?: () => number;
  log?: (msg: string) => void;
}

export function createHost(cfg: HostConfig) {
  const f = cfg.fetch ?? fetch;
  const log = cfg.log ?? (() => {});
  const proxyCfg: ProxyClientCfg = { proxyUrl: cfg.proxyUrl, hostToken: cfg.hostToken, fetch: f, sleep: cfg.sleep };
  const gate = new Map<string, Promise<unknown>>();

  /** Serialise work per task inside this process (the kernel's epoch fences other processes). */
  function withTask<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = gate.get(taskId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    gate.set(taskId, next);
    next.finally(() => { if (gate.get(taskId) === next) gate.delete(taskId); }).catch(() => {});
    return next;
  }

  function kernelOpts(template: TemplateId) {
    const registry = buildRegistry(cfg.domain, proxyCfg);
    const notifier: ApprovalNotifier = {
      async push(record, ctx) {
        const r = await f(`${cfg.gatewayUrl}/internal/approvals`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${cfg.internalToken}` },
          body: JSON.stringify({ domain: ctx.domain, taskId: ctx.taskId, outbox: record }),
        });
        if (!r.ok) throw new Error(`gateway approvals ${r.status}`);
        return (await r.json()) as { cardRef?: string };
      },
    };
    return {
      registry, notifier,
      model: (cfg.modelFor ?? ((t) => createMockModel(t)))(template, registry),
      restartLimit: cfg.restartLimit, maxTurns: cfg.maxTurns, clock: cfg.clock,
      requireProof: true, // never accept an approval the gateway did not sign
    };
  }

  const templateOf = (taskId: string): TemplateId => {
    const s = readTaskSummary(taskPath(cfg.dataDir, cfg.domain, taskId));
    return s.template as TemplateId;
  };
  const exists = (taskId: string) => existsSync(taskPath(cfg.dataDir, cfg.domain, taskId));

  function openKernel(taskId: string): Kernel {
    return Kernel.open(cfg.dataDir, cfg.domain, taskId, kernelOpts(templateOf(taskId)));
  }

  async function deliverTo(
    taskId: string, ev: InboundEvent, create?: { template: TemplateId; title?: string },
  ) {
    return withTask(taskId, async () => {
      let k: Kernel;
      if (!exists(taskId)) {
        if (!create) return { status: 404 as const, body: { ok: false, error: "TASK_NOT_FOUND" } };
        const tpl = TEMPLATES[create.template];
        if (!tpl) return { status: 400 as const, body: { ok: false, error: "UNKNOWN_TEMPLATE" } };
        if (tpl.domain !== cfg.domain) return { status: 400 as const, body: { ok: false, error: `TEMPLATE_NOT_IN_DOMAIN:${cfg.domain}` } };
        k = Kernel.create(cfg.dataDir, { taskId, domain: cfg.domain, template: create.template }, kernelOpts(create.template));
        if (create.title)
          k.deliver({ requestId: `${ev.requestId}#title`, source: "host", type: "memory.set", payload: { ns: "business", key: "title", value: create.title, actor: "host" } });
      } else k = openKernel(taskId);
      try {
        const r = await k.handle(ev);
        const t = k.store.getTask();
        // Keep the kernel's durable decision receipt separate from the task's current execution state.
        const decisionStatus = ev.type === "outbox.decision" ? r.status : undefined;
        return { status: 200 as const, body: { ...r, decisionStatus, status: t.status, waitOn: t.waitOn } };
      } catch (e) {
        log(`[host:${cfg.domain}] task ${taskId} agent error: ${(e as Error).message}`);
        return { status: 502 as const, body: { ok: false, error: "AGENT_ERROR", message: (e as Error).message } };
      } finally {
        k.close();
      }
    });
  }

  /** Resume tasks left RUNNING by a crash (called at startup). */
  async function recoverAll(): Promise<string[]> {
    const dir = join(cfg.dataDir, cfg.domain);
    if (!existsSync(dir)) return [];
    const ran: string[] = [];
    for (const file of readdirSync(dir).filter((x) => x.endsWith(".sqlite"))) {
      const id = file.slice(0, -".sqlite".length);
      try {
        if (readTaskSummary(join(dir, file)).status !== "RUNNING") continue;
        await withTask(id, async () => {
          const k = openKernel(id);
          try { await k.run(); ran.push(id); } finally { k.close(); }
        });
      } catch (e) {
        log(`[host:${cfg.domain}] recovery of ${id} failed: ${(e as Error).message}`);
      }
    }
    return ran;
  }

  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true, domain: cfg.domain }));
  app.use("*", async (c, next) => {
    if (c.req.path === "/health") return next();
    if (!bearerMatches(c.req.header("authorization"), cfg.internalToken)) return c.json({ ok: false, error: "unauthorized" }, 401);
    return next();
  });

  app.get("/tasks", (c) => {
    const dir = join(cfg.dataDir, cfg.domain);
    const tasks = existsSync(dir)
      ? readdirSync(dir).filter((x) => x.endsWith(".sqlite")).flatMap((x) => {
          try { return [readTaskSummary(join(dir, x))]; } catch { return []; }
        })
      : [];
    tasks.sort((a, b) => b.createdAt - a.createdAt);
    return c.json({ tasks });
  });

  app.get("/tasks/:id", async (c) => {
    const id = c.req.param("id");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !exists(id)) return c.json({ ok: false, error: "TASK_NOT_FOUND" }, 404);
    return withTask(id, async () => {
      const k = openKernel(id);
      try { return c.json(k.snapshot()); } finally { k.close(); }
    });
  });

  app.post("/tasks/:id/events", async (c) => {
    const id = c.req.param("id");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return c.json({ ok: false, error: "BAD_TASK_ID" }, 400);
    const b = await c.req.json().catch(() => null);
    if (!b?.requestId || !b?.type || !b?.source) return c.json({ ok: false, error: "requestId, source, type required" }, 400);
    const r = await deliverTo(id, { requestId: b.requestId, source: b.source, type: b.type, payload: b.payload }, b.create);
    return c.json(r.body, r.status);
  });

  app.post("/tasks/:id/run", async (c) => {
    const id = c.req.param("id");
    if (!exists(id)) return c.json({ ok: false, error: "TASK_NOT_FOUND" }, 404);
    return withTask(id, async () => {
      const k = openKernel(id);
      try { await k.run(); return c.json({ ok: true, status: k.store.getTask().status }); }
      catch (e) { return c.json({ ok: false, error: "AGENT_ERROR", message: (e as Error).message }, 502); }
      finally { k.close(); }
    });
  });

  return { app, recoverAll, deliverTo };
}

/** Constant-time `Authorization: Bearer <token>` check. */
function bearerMatches(header: string | undefined, token: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return !!token && timingSafeEqual(h(header ?? ""), h(`Bearer ${token}`));
}
