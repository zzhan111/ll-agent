import { describe, expect, it } from "vitest";
import { createTimerApp, TimerService, type FiredEvent } from "../src/index.js";

function setup(opts: { failDeliver?: () => boolean } = {}) {
  let real = 1_000_000;
  const delivered: FiredEvent[] = [];
  const svc = new TimerService({
    dbPath: ":memory:", clock: () => real, retryBaseMs: 1000,
    async deliver(ev) { if (opts.failDeliver?.()) throw new Error("down"); delivered.push(ev); },
  });
  return { svc, delivered, advanceReal: (ms: number) => (real += ms) };
}
const H72 = 72 * 3600_000;

describe("TimerService", () => {
  it("create is idempotent on timerId (never arms two)", () => {
    const { svc } = setup();
    const a = svc.create({ timerId: "t1:c1", taskId: "t1", domain: "finance", delayMs: H72 });
    const b = svc.create({ timerId: "t1:c1", taskId: "t1", domain: "finance", delayMs: 5 });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.timer.fireAt).toBe(a.timer.fireAt);
    expect(svc.list()).toHaveLength(1);
  });

  it("does not fire before due; fires once with requestId timer:<id> when due", async () => {
    const { svc, delivered, advanceReal } = setup();
    svc.create({ timerId: "x", taskId: "t1", domain: "finance", delayMs: 10_000, payload: { reason: "催办" } });
    expect(await svc.tick()).toHaveLength(0);
    advanceReal(10_001);
    expect(await svc.tick()).toHaveLength(1);
    expect(await svc.tick()).toHaveLength(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ requestId: "timer:x", domain: "finance", taskId: "t1", type: "timer.fired" });
    expect(delivered[0]!.payload.payload).toEqual({ reason: "催办" });
    expect(svc.get("x")!.status).toBe("FIRED");
  });

  it("advance(72h) is time travel: fires the 72h timer instantly and shifts now()", async () => {
    const { svc, delivered } = setup();
    svc.create({ timerId: "x", taskId: "t1", domain: "finance", delayMs: H72 });
    const before = svc.now();
    const r = await svc.advance(H72);
    expect(r.fired.map((t) => t.timerId)).toEqual(["x"]);
    expect(svc.now() - before).toBe(H72);
    expect(delivered).toHaveLength(1);
    expect(svc.clockInfo().offsetMs).toBe(H72);
  });

  it("a timer created after time travel is relative to the virtual clock", async () => {
    const { svc } = setup();
    await svc.advance(H72);
    const t = svc.create({ timerId: "y", taskId: "t", domain: "tech", delayMs: 1000 }).timer;
    expect(t.fireAt).toBe(svc.now() + 1000);
  });

  it("cancelled timers never fire", async () => {
    const { svc, delivered } = setup();
    svc.create({ timerId: "x", taskId: "t1", domain: "finance", delayMs: 1000 });
    svc.cancel("x");
    await svc.advance(H72);
    expect(delivered).toHaveLength(0);
    expect(svc.get("x")!.status).toBe("CANCELLED");
  });

  it("delivery failure keeps it ARMED and retries with backoff; success later marks FIRED", async () => {
    let down = true;
    const { svc, delivered, advanceReal } = setup({ failDeliver: () => down });
    svc.create({ timerId: "x", taskId: "t1", domain: "finance", delayMs: 100 });
    advanceReal(200);
    expect(await svc.tick()).toHaveLength(0);
    expect(svc.get("x")).toMatchObject({ status: "ARMED", attempts: 1 });
    down = false;
    expect(await svc.tick()).toHaveLength(0);       // still inside backoff window
    advanceReal(1001);
    expect(await svc.tick()).toHaveLength(1);
    expect(delivered).toHaveLength(1);
  });

  it("concurrent ticks do not double-deliver", async () => {
    const { svc, delivered } = setup();
    svc.create({ timerId: "x", taskId: "t1", domain: "finance", fireAt: 0 });
    await Promise.all([svc.tick(), svc.tick(), svc.tick()]);
    expect(delivered).toHaveLength(1);
  });

  it("fireNow fires one timer regardless of schedule", async () => {
    const { svc, delivered } = setup();
    svc.create({ timerId: "x", taskId: "t1", domain: "finance", delayMs: H72 });
    expect((await svc.fireNow("x"))!.status).toBe("FIRED");
    expect(delivered).toHaveLength(1);
  });
});

describe("HTTP API", () => {
  const req = (app: ReturnType<typeof createTimerApp>, path: string, init: RequestInit & { json?: unknown } = {}, token = "tok") =>
    app.request(path, {
      ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers as any) },
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    });

  it("requires the internal token (except /health)", async () => {
    const app = createTimerApp(setup().svc, { token: "tok" });
    expect((await app.request("/health")).status).toBe(200);
    expect((await app.request("/timers")).status).toBe(401);
    expect((await req(app, "/timers", {}, "bad")).status).toBe(401);
  });

  it("POST /timers -> 201 then 200 (idempotent); POST /admin/advance {hours:72} fires it", async () => {
    const { svc, delivered } = setup();
    const app = createTimerApp(svc, { token: "tok" });
    const body = { timerId: "t1:c1", taskId: "t1", domain: "finance", delayMs: H72, payload: { reason: "r" } };
    expect((await req(app, "/timers", { method: "POST", json: body })).status).toBe(201);
    expect((await req(app, "/timers", { method: "POST", json: body })).status).toBe(200);
    const adv = await (await req(app, "/admin/advance", { method: "POST", json: { hours: 72 } })).json();
    expect(adv.fired).toHaveLength(1);
    expect(adv.clock.offsetMs).toBe(H72);
    expect(delivered).toHaveLength(1);
    const list = await (await req(app, "/timers?taskId=t1")).json();
    expect(list.timers[0].status).toBe("FIRED");
  });

  it("validation errors", async () => {
    const app = createTimerApp(setup().svc, { token: "tok" });
    expect((await req(app, "/timers", { method: "POST", json: { timerId: "x" } })).status).toBe(400);
    expect((await req(app, "/timers", { method: "POST", json: { timerId: "x", taskId: "t", domain: "d", delayMs: -1 } })).status).toBe(400);
    expect((await req(app, "/admin/advance", { method: "POST", json: {} })).status).toBe(400);
    expect((await req(app, "/timers/none")).status).toBe(404);
  });
});

describe("persistence", () => {
  it("the virtual clock offset and armed timers survive a restart", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const d = mkdtempSync(join(tmpdir(), "tm-"));
    try {
      const mk = () => new TimerService({ dbPath: join(d, "t.sqlite"), clock: () => 5_000_000, async deliver() {} });
      const a = mk();
      a.create({ timerId: "x", taskId: "t", domain: "finance", delayMs: 1000 });
      await a.advance(500);
      a.close();
      const b = mk();
      expect(b.clockInfo().offsetMs).toBe(500);
      expect(b.get("x")!.status).toBe("ARMED");
      expect((await b.advance(600)).fired).toHaveLength(1);
      b.close();
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});
