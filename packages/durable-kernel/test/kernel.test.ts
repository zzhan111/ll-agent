import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Kernel, StaleEpochError, ToolRegistry, taskPath } from "../src/index.js";
import { build, execCount } from "./fixtures/scenario.js";
import { ev, opts, runChild } from "./helpers.js";

const lines = (f: string) => { try { return readFileSync(f, "utf8").split("\n").filter(Boolean); } catch { return []; } };
const kinds = (k: Kernel) => k.store.transcript().map((r) => r.kind);

describe("requestId idempotency", () => {
  it("duplicate requestId returns stored result and does not re-trigger the agent", async () => {
    const o = opts({ script: ["sleep", "sleep"] });
    const k = build(o, true);
    const a = await k.handle(ev("r1"));
    expect(a.duplicate).toBe(false);
    const before = k.store.transcript().length;
    const b = await k.handle(ev("r1"));
    expect(b.duplicate).toBe(true);
    expect(k.store.transcript().length).toBe(before);
    expect(kinds(k).filter((x) => x === "assistant")).toHaveLength(1); // model ran once
    expect(k.store.getTask().status).toBe("SLEEPING");
  });

  it("a second request id is processed normally", async () => {
    const o = opts({ script: ["sleep", "sleep"] });
    const k = build(o, true);
    await k.handle(ev("r1"));
    await k.handle(ev("r2"));
    expect(kinds(k).filter((x) => x === "assistant")).toHaveLength(2);
  });
});

describe("effect sandwich", () => {
  it("INTENT is durable before the side effect; RESULT after", async () => {
    const o = opts({ script: [[{ id: "c1", tool: "lookup", args: {} }]] });
    const seen: string[] = [];
    const k = build(o, true);
    // wrap lookup to peek at the DB through a separate connection while it executes
    const peek = () => {
      const d = new Database(k.store.path, { readonly: true });
      const r = d.prepare("SELECT state FROM effects WHERE call_id='c1'").get() as any;
      d.close();
      return r?.state;
    };
    const reg = ToolRegistry.create([
      { name: "lookup", replay: "safe", risk: "read", execute: () => { seen.push(peek()); return "x"; } },
    ]);
    const k2 = Kernel.open(o.dataDir, "tech", "t1", { registry: reg, model: (k as any).o.model });
    k.close();
    await k2.handle(ev("r1"));
    expect(seen).toEqual(["INTENT"]);
    expect(k2.store.getEffect("c1")!.state).toBe("DONE");
    expect(kinds(k2)).toEqual(["user", "assistant", "tool_intent", "tool_result", "assistant"]);
  });

  it("tool errors are recorded as ERROR results, not retried", async () => {
    const o = opts({ script: [[{ id: "c1", tool: "lookup", args: {} }]] });
    const k0 = build(o, true); k0.close();
    const reg = ToolRegistry.create([
      { name: "lookup", replay: "safe", risk: "read", execute: () => { throw new Error("boom"); } },
    ]);
    const k = Kernel.open(o.dataDir, "tech", "t1", { registry: reg, model: (k0 as any).o.model });
    await k.handle(ev("r1"));
    expect(k.store.getEffect("c1")!.state).toBe("ERROR");
    const res = k.store.transcript().find((r) => r.kind === "tool_result")!;
    expect(res.payload).toEqual({ ok: false, error: "boom" });
  });

  it("unknown tool yields an ERROR result without executing anything", async () => {
    const o = opts({ script: [[{ id: "c1", tool: "nope", args: {} }]] });
    const k = build(o, true);
    await k.handle(ev("r1"));
    expect(k.store.getEffect("c1")!.state).toBe("ERROR");
    expect(lines(o.execLog)).toEqual([]);
  });
});

describe("crash recovery (real SIGKILL)", () => {
  it("replay:safe tool is re-run automatically after a crash", async () => {
    const o = opts({ script: [[{ id: "c1", tool: "lookup", args: {} }]], crashTool: "lookup", crashTimes: 1 });
    expect(runChild(o, true).signal).toBe(null);          // create + sleeping, no event yet
    const crashed = runChild(o, false, ev("r1"));
    expect(crashed.signal).toBe("SIGKILL");
    const k = build(o, false);
    expect(k.store.getEffect("c1")!.state).toBe("INTENT"); // left dangling on disk
    expect(k.store.getTask().status).toBe("RUNNING");
    await k.run();
    expect(k.store.getEffect("c1")).toMatchObject({ state: "DONE", attempts: 2 });
    expect(execCount(o.execLog, "lookup")).toBe(2);
    expect(k.store.getTask().status).toBe("DONE"); // script ended -> model says done
  });

  it("replay:unsafe tool is NEVER re-run; model is told INTERRUPTED", async () => {
    const o = opts({ script: [[{ id: "c1", tool: "probe", args: {} }]], crashTool: "probe", crashTimes: 1 });
    runChild(o, true);
    expect(runChild(o, false, ev("r1")).signal).toBe("SIGKILL");
    const k = build(o, false);
    await k.run();
    expect(execCount(o.execLog, "probe")).toBe(1);               // not re-run
    expect(k.store.getEffect("c1")!.state).toBe("INTERRUPTED");
    const intr = k.store.transcript().find((r) => r.kind === "interrupted")!;
    expect(intr.callId).toBe("c1");
    expect(intr.payload.status).toBe("INTERRUPTED");
    expect(intr.payload.message).toContain("核查");
    // and the model got another turn after seeing it
    expect(kinds(k).at(-1)).toBe("assistant");
    expect(k.store.getTask().restartCount).toBe(1);
  });

  it("safe tool stops being auto-replayed once restartLimit is exhausted", async () => {
    const o = opts({
      script: [[{ id: "c1", tool: "lookup", args: {} }]], crashTool: "lookup", crashTimes: 99, restartLimit: 1,
    });
    runChild(o, true);
    expect(runChild(o, false, ev("r1")).signal).toBe("SIGKILL"); // attempt 1
    expect(runChild(o, false).signal).toBe("SIGKILL");           // replay (attempt 2) = the 1 allowed
    const k = build(o, false);
    await k.run();                                                // limit reached
    expect(execCount(o.execLog, "lookup")).toBe(2);
    expect(k.store.getEffect("c1")).toMatchObject({ state: "INTERRUPTED", attempts: 2 });
  });

  it("completed effects are not re-executed on later wake-ups", async () => {
    const o = opts({ script: [[{ id: "c1", tool: "lookup", args: {} }], "sleep", "sleep"] });
    const k = build(o, true);
    await k.handle(ev("r1"));
    k.close();
    const k2 = build(o, false);
    await k2.handle(ev("r2"));
    expect(execCount(o.execLog, "lookup")).toBe(1);
  });

  it("crash after outbox commit but before the card is pushed: card is re-sent on recovery", async () => {
    const o = opts({ script: [[{ id: "w1", tool: "create_pr", args: { title: "fix" } }]], crashNotify: true });
    runChild(o, true);
    expect(runChild(o, false, ev("r1")).signal).toBe("SIGKILL");
    const k0 = build({ ...o, crashNotify: false }, false);
    const ob = k0.store.outbox("PENDING");
    expect(ob).toHaveLength(1);
    expect(ob[0]!.notifiedAt).toBeNull();
    await k0.run();
    expect(k0.store.outbox("PENDING")[0]!.notifiedAt).not.toBeNull();
    expect(k0.store.outbox("PENDING")[0]!.cardRef).toBe(`card-${ob[0]!.id}`);
    expect(k0.store.getTask().status).toBe("SLEEPING");
  });
});

describe("outbox interceptor", () => {
  const writeScript = [[{ id: "w1", tool: "create_pr", args: { title: "fix npe" } }], "sleep"] as any;

  it("write tool is not executed: PENDING record, card pushed once, task sleeps", async () => {
    const o = opts({ script: writeScript });
    const k = build(o, true);
    await k.handle(ev("r1"));
    expect(lines(o.execLog)).toEqual([]);
    const [ob] = k.store.outbox();
    expect(ob).toMatchObject({ status: "PENDING", tool: "create_pr" });
    expect(lines(o.notifyLog!)).toEqual([ob!.id]);
    expect(k.store.getEffect("w1")!.state).toBe("PENDING_APPROVAL");
    expect(k.store.getTask()).toMatchObject({ status: "SLEEPING", waitOn: { type: "outbox", ref: ob!.id } });
    await k.run(); // no-op while sleeping
    expect(lines(o.notifyLog!)).toHaveLength(1);
  });

  it("approve: executes exactly once with a stable idempotency key; duplicate/second decisions are inert", async () => {
    const o = opts({ script: writeScript });
    const k = build(o, true);
    await k.handle(ev("r1"));
    const id = k.store.outbox()[0]!.id;
    const decision = ev("d1", "outbox.decision", { outboxId: id, decision: "APPROVED", actor: "zhang" }, "dingtalk");
    await k.handle(decision);
    expect(execCount(o.execLog, "create_pr")).toBe(1);
    expect(lines(o.execLog + ".idem")).toEqual(["create_pr t1:w1"]);
    expect(k.store.getOutbox(id)!.status).toBe("EXECUTED");
    expect(k.store.getEffect("w1")!.state).toBe("DONE");

    const dup = await k.handle(decision);                       // same requestId
    expect(dup.duplicate).toBe(true);
    const again = await k.handle(ev("d2", "outbox.decision", { outboxId: id, decision: "APPROVED" })); // new requestId
    expect(again).toMatchObject({ ok: false, error: "OUTBOX_ALREADY_EXECUTED" });
    expect(execCount(o.execLog, "create_pr")).toBe(1);
  });

  it("reject: nothing executes; rejection note is the tool result; model resumes with it", async () => {
    const o = opts({ script: writeScript });
    const k = build(o, true);
    await k.handle(ev("r1"));
    const id = k.store.outbox()[0]!.id;
    await k.handle(ev("d1", "outbox.decision", { outboxId: id, decision: "REJECTED", actor: "zhang", note: "PR 标题要带工单号" }));
    expect(execCount(o.execLog, "create_pr")).toBe(0);
    expect(k.store.getEffect("w1")!.state).toBe("REJECTED");
    const res = k.store.transcript().find((r) => r.kind === "tool_result")!;
    expect(res.payload).toMatchObject({ ok: false, error: "REJECTED_BY_HUMAN", note: "PR 标题要带工单号" });
    expect(kinds(k).at(-1)).toBe("assistant"); // model got its next turn
  });

  it("reject with resume:false keeps the task asleep until console.resume; memory edit is visible after", async () => {
    const o = opts({ script: [[{ id: "w1", tool: "create_pr", args: {} }], "sleep", "sleep"] as any });
    const k = build(o, true);
    await k.handle(ev("r1"));
    const id = k.store.outbox()[0]!.id;
    await k.handle(ev("d1", "outbox.decision", { outboxId: id, decision: "REJECTED", note: "x", resume: false }));
    expect(k.store.getTask()).toMatchObject({ status: "SLEEPING", waitOn: { type: "external", ref: "resume" } });
    const assistants = () => kinds(k).filter((x) => x === "assistant").length;
    expect(assistants()).toBe(1);
    await k.handle(ev("m1", "memory.set", { key: "pr_rule", value: "标题必须带工单号", actor: "zhang" }));
    expect(assistants()).toBe(1);                                   // memory edit alone does not wake
    expect(k.view().memory).toEqual({ pr_rule: "标题必须带工单号" });
    await k.handle(ev("c1", "console.resume", { actor: "zhang" }));
    expect(assistants()).toBe(2);
    expect(k.store.stateHistory()).toHaveLength(1);
  });

  it("crash while executing an approved write: not re-run, outbox INTERRUPTED, model told to verify", async () => {
    const o = opts({ script: [[{ id: "w1", tool: "create_pr", args: {} }], "sleep"] as any, crashTool: "create_pr", crashTimes: 1 });
    runChild(o, true);
    runChild(o, false, ev("r1"));
    const k0 = build(o, false);
    const id = k0.store.outbox()[0]!.id;
    k0.close();
    expect(runChild(o, false, ev("d1", "outbox.decision", { outboxId: id, decision: "APPROVED" })).signal).toBe("SIGKILL");
    const k = build(o, false);
    await k.run();
    expect(execCount(o.execLog, "create_pr")).toBe(1);
    expect(k.store.getOutbox(id)!.status).toBe("INTERRUPTED");
    expect(k.store.getEffect("w1")!.state).toBe("INTERRUPTED");
    expect(kinds(k)).toContain("interrupted");
  });

  it("two pending outboxes: approving one executes it, task keeps sleeping on the other", async () => {
    const o = opts({ script: [[{ id: "w1", tool: "create_pr", args: {} }, { id: "w2", tool: "create_pr", args: {} }], "sleep"] as any });
    const k = build(o, true);
    await k.handle(ev("r1"));
    const [a, b] = k.store.outbox();
    await k.handle(ev("d1", "outbox.decision", { outboxId: a!.id, decision: "APPROVED" }));
    expect(execCount(o.execLog, "create_pr")).toBe(1);
    expect(k.store.getOutbox(b!.id)!.status).toBe("PENDING");
    expect(k.store.getTask()).toMatchObject({ status: "SLEEPING", waitOn: { type: "outbox", ref: b!.id } });
  });
});

describe("concurrency & wake-ups", () => {
  it("an event arriving during a model call is not lost (no sleep while dirty)", async () => {
    const o = opts({ script: ["sleep", "sleep", "sleep"] as any });
    let k!: Kernel;
    let fired = false;
    k = build(o, true, { onModel: () => { if (!fired) { fired = true; k.deliver(ev("late", "webhook", { n: 2 })); } } });
    await k.handle(ev("r1"));
    expect(kinds(k).filter((x) => x === "assistant")).toHaveLength(2); // model re-ran for the late event
    expect(kinds(k).filter((x) => x === "user")).toHaveLength(2);
  });

  it("a stale runner is fenced off by the epoch", async () => {
    const o = opts({ script: [[{ id: "c1", tool: "lookup", args: {} }], "sleep"] as any });
    const k = build(o, true);
    const stale = k.store.claim();
    k.store.claim(); // someone else claims
    expect(() => k.store.tx(() => k.store.append("system", {}), stale)).toThrow(StaleEpochError);
  });
});

describe("storage guarantees", () => {
  it("transcript is append-only (UPDATE/DELETE aborted by trigger)", async () => {
    const o = opts({ script: ["sleep"] as any });
    const k = build(o, true);
    await k.handle(ev("r1"));
    expect(() => k.store.db.prepare("UPDATE transcript SET payload='{}'").run()).toThrow(/append-only/);
    expect(() => k.store.db.prepare("DELETE FROM transcript").run()).toThrow(/append-only/);
  });

  it("audit log is a hash chain; tampering is detected", async () => {
    const o = opts({ script: [[{ id: "c1", tool: "lookup", args: {} }], "sleep"] as any });
    const k = build(o, true);
    await k.handle(ev("r1"));
    expect(k.store.auditLog().length).toBeGreaterThan(2);
    expect(k.store.verifyAudit()).toBeNull();
    k.store.db.prepare("UPDATE audit_log SET actor='mallory' WHERE seq=2").run();
    expect(k.store.verifyAudit()).toBe(2);
  });

  it("one task = one file under data/<domain>/; ids cannot escape the directory", () => {
    expect(taskPath("/d", "finance", "abc_1")).toBe(join("/d", "finance", "abc_1.sqlite"));
    expect(() => taskPath("/d", "tech", "../x")).toThrow();
    expect(() => taskPath("/d", "../tech", "x")).toThrow();
    const o = opts();
    build(o, true);
    expect(() => build(o, true)).toThrow(/already exists/);
  });

  it("events to a DONE task are recorded but do not wake it", async () => {
    const o = opts({ script: [] });
    const k = build(o, true);
    await k.handle(ev("r1"));
    expect(k.store.getTask().status).toBe("DONE");
    const r = await k.handle(ev("r2"));
    expect(r).toMatchObject({ ok: false, error: "TASK_DONE" });
  });
});

describe("tool registry", () => {
  it("defaults to replay:unsafe and risk:write (fail closed)", () => {
    const r = ToolRegistry.create([{ name: "x", execute: () => 1 }]);
    expect(r.get("x")).toMatchObject({ replay: "unsafe", risk: "write" });
  });
  it("rejects replay:safe + risk:write", () => {
    expect(() => ToolRegistry.create([{ name: "x", replay: "safe", risk: "write", execute: () => 1 }])).toThrow(/incompatible/);
  });
  it("finance-style registry forbids exec-tagged tools", () => {
    expect(() =>
      ToolRegistry.create([{ name: "shell", tags: ["exec"], risk: "read", execute: () => 1 }], { forbidTags: ["exec", "shell"] }),
    ).toThrow(/forbidden/);
  });
  it("rejects duplicate names", () => {
    expect(() => ToolRegistry.create([{ name: "x", execute: () => 1 }, { name: "x", execute: () => 1 }])).toThrow(/duplicate/);
  });
});

describe("approval proof", () => {
  it("canonicalJson ignores key order; proof binds tool+args+outbox", async () => {
    const { approvalProof, verifyApprovalProof, canonicalJson } = await import("../src/index.js");
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
    const i = { domain: "tech", taskId: "t1", outboxId: "ob1", tool: "git_create_pr", args: { x: 1, y: 2 } };
    const p = approvalProof("s3cret", i);
    expect(verifyApprovalProof("s3cret", p, { ...i, args: { y: 2, x: 1 } })).toBe(true);
    expect(verifyApprovalProof("s3cret", p, { ...i, args: { x: 1, y: 3 } })).toBe(false);
    expect(verifyApprovalProof("s3cret", p, { ...i, outboxId: "ob2" })).toBe(false);
    expect(verifyApprovalProof("other", p, i)).toBe(false);
    expect(verifyApprovalProof("s3cret", undefined, i)).toBe(false);
  });

  it("requireProof: APPROVED without proof is refused; proof reaches the tool context", async () => {
    const o = opts({ script: [[{ id: "w1", tool: "create_pr", args: {} }], "sleep"] as any });
    const k0 = build(o, true); k0.close();
    const ctxs: any[] = [];
    const reg = ToolRegistry.create([{ name: "create_pr", execute: (_a, c) => { ctxs.push(c); return 1; } }]);
    const k = Kernel.open(o.dataDir, "tech", "t1", { registry: reg, model: (k0 as any).o.model, requireProof: true });
    await k.handle(ev("r1"));
    const id = k.store.outbox()[0]!.id;
    const bad = await k.handle(ev("d1", "outbox.decision", { outboxId: id, decision: "APPROVED" }));
    expect(bad).toMatchObject({ ok: false, error: "MISSING_APPROVAL_PROOF" });
    expect(k.store.getOutbox(id)!.status).toBe("PENDING");
    await k.handle(ev("d2", "outbox.decision", { outboxId: id, decision: "APPROVED", proof: "PROOF" }));
    expect(ctxs).toHaveLength(1);
    expect(ctxs[0]).toMatchObject({ outboxId: id, approvalProof: "PROOF", idempotencyKey: "t1:w1" });
  });

  it("approval proof expires after TTL and binds optional artifactHash", async () => {
    const { approvalProof, verifyApprovalProof, parseApprovalProofExpiry } = await import("../src/index.js");
    const base = { domain: "tech", taskId: "t1", outboxId: "ob1", tool: "git_create_pr", args: { x: 1 }, artifactHash: "deadbeef" };
    const p = approvalProof("s3cret", base, { now: 10_000, ttlMs: 5_000 });
    expect(parseApprovalProofExpiry(p)).toBe(15_000);
    expect(verifyApprovalProof("s3cret", p, base, { now: 14_999 })).toBe(true);
    expect(verifyApprovalProof("s3cret", p, base, { now: 15_000 })).toBe(false);
    expect(verifyApprovalProof("s3cret", p, { ...base, artifactHash: "cafebabe" }, { now: 14_000 })).toBe(false);
  });

  it("expired pending outbox refuses late approval with OUTBOX_EXPIRED", async () => {
    let now = 1_000;
    const o = opts({ script: [[{ id: "w1", tool: "create_pr", args: {} }], "sleep"] as any });
    const k0 = build(o, true); k0.close();
    const reg = ToolRegistry.create([{ name: "create_pr", execute: () => 1 }]);
    const k = Kernel.open(o.dataDir, "tech", "t1", { registry: reg, model: (k0 as any).o.model, clock: () => now, outboxTtlMs: 5_000 });
    await k.handle(ev("r1"));
    const ob = k.store.outbox()[0]!;
    expect(ob.expiresAt).toBe(6_000);
    now = 6_001;
    const res = await k.handle(ev("d1", "outbox.decision", { outboxId: ob.id, decision: "APPROVED", proof: "p" }));
    expect(res).toMatchObject({ ok: false, error: "OUTBOX_EXPIRED" });
    expect(k.store.getOutbox(ob.id)!.status).toBe("EXPIRED");
    expect(k.store.getEffect("w1")!.state).toBe("ERROR");
    expect(execCount(o.execLog, "create_pr")).toBe(0);
  });

  it("deriveDomainHostToken derives distinct deterministic domain-bound tokens", async () => {
    const { deriveDomainHostToken } = await import("../src/index.js");
    const t1 = deriveDomainHostToken("master-secret", "tech");
    const t2 = deriveDomainHostToken("master-secret", "tech");
    const f1 = deriveDomainHostToken("master-secret", "finance");
    expect(t1).toBe(t2);
    expect(t1).toMatch(/^llht_tech_[0-9a-f]{64}$/);
    expect(f1).toMatch(/^llht_finance_[0-9a-f]{64}$/);
    expect(t1).not.toBe(f1);
  });
});
