import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { TimerService } from "./service.js";

export function createTimerApp(svc: TimerService, opts: { token: string }) {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true }));
  app.use("*", async (c, next) => {
    if (c.req.path === "/health") return next();
    if (!bearerMatches(c.req.header("authorization"), opts.token)) return c.json({ ok: false, error: "unauthorized" }, 401);
    return next();
  });

  app.post("/timers", async (c) => {
    const b = await c.req.json().catch(() => null);
    if (!b?.timerId || !b?.taskId || !b?.domain || (b.fireAt == null && b.delayMs == null))
      return c.json({ ok: false, error: "timerId, taskId, domain and fireAt|delayMs required" }, 400);
    if (b.delayMs != null && !(Number(b.delayMs) > 0)) return c.json({ ok: false, error: "delayMs must be > 0" }, 400);
    const { timer, created } = svc.create(b);
    return c.json({ ok: true, created, timer }, created ? 201 : 200);
  });
  app.get("/timers", (c) => c.json({ ok: true, clock: svc.clockInfo(), timers: svc.list({ taskId: c.req.query("taskId"), status: c.req.query("status") }) }));
  app.get("/timers/:id", (c) => {
    const t = svc.get(c.req.param("id"));
    return t ? c.json({ ok: true, timer: t }) : c.json({ ok: false, error: "not found" }, 404);
  });
  app.delete("/timers/:id", (c) => {
    const t = svc.cancel(c.req.param("id"));
    return t ? c.json({ ok: true, timer: t }) : c.json({ ok: false, error: "not found" }, 404);
  });

  app.get("/clock", (c) => c.json({ ok: true, ...svc.clockInfo() }));
  app.post("/admin/advance", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const ms = b.ms ?? (b.hours != null ? Number(b.hours) * 3600_000 : NaN);
    if (!(ms > 0)) return c.json({ ok: false, error: "ms or hours must be > 0" }, 400);
    const r = await svc.advance(ms);
    return c.json({ ok: true, ...r });
  });
  app.post("/admin/clock/reset", (c) => { svc.resetClock(); return c.json({ ok: true, ...svc.clockInfo() }); });
  app.post("/admin/fire/:id", async (c) => {
    const t = await svc.fireNow(c.req.param("id"));
    return t ? c.json({ ok: true, timer: t }) : c.json({ ok: false, error: "not found" }, 404);
  });
  return app;
}

/** Constant-time `Authorization: Bearer <token>` check. */
function bearerMatches(header: string | undefined, token: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return !!token && timingSafeEqual(h(header ?? ""), h(`Bearer ${token}`));
}
