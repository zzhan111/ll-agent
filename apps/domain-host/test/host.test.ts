import { describe, expect, it } from "vitest";
import { approvalProof, Kernel } from "@ll/durable-kernel";
import { createProxyApp, ProxyDb, SandboxRunner, ToolError } from "@ll/tool-proxy";
import { assertNoBusinessSecrets, buildRegistry } from "../src/index.js";
import { FIN_TEXT, HOST_TOKEN, SECRET, SENTRY, stack } from "./harness.js";

const SRE = { create: { template: "sre-guard", title: "order-api NPE" } };
const AP = { create: { template: "ap-reconciler", title: "闲鱼回收订单对账" } };
const world = (s: ReturnType<typeof stack>) => s.proxyDb.world();
const toolCalls = (s: ReturnType<typeof stack>, tool: string) => s.proxyDb.callLog().filter((l: any) => l.tool === tool && l.outcome === "OK").length;

describe("host API", () => {
  it("requires the internal token; unknown task 404; wrong-domain template 400; bad body 400", async () => {
    const s = stack("tech");
    expect((await s.call("/tasks", { token: "nope" })).status).toBe(401);
    expect((await s.call("/tasks/nope")).status).toBe(404);
    expect((await s.event("x1", "webhook.sentry", SENTRY)).status).toBe(404); // no create
    expect((await s.event("x1", "webhook.sentry", SENTRY, { create: { template: "ap-reconciler" } })).status).toBe(400);
    expect((await s.call("/tasks/x1/events", { json: { type: "x" } })).status).toBe(400);
    expect((await s.call("/tasks/..%2Fetc/events", { json: { requestId: "r", source: "s", type: "t" } })).status).toBe(400);
  });

  it("lists tasks with summaries", async () => {
    const s = stack("tech");
    await s.event("sre-1", "webhook.sentry", SENTRY, SRE);
    const { body } = await s.call("/tasks");
    expect(body.tasks).toHaveLength(1);
    expect(body.tasks[0]).toMatchObject({ taskId: "sre-1", domain: "tech", template: "sre-guard", title: "order-api NPE", status: "SLEEPING", pendingApprovals: 1 });
  });

  it("same requestId twice: second is a duplicate and nothing re-runs", async () => {
    const s = stack("tech");
    const a = await s.event("sre-1", "webhook.sentry", SENTRY, { ...SRE, requestId: "R1" });
    const b = await s.event("sre-1", "webhook.sentry", SENTRY, { requestId: "R1" });
    expect(a.body.duplicate).toBe(false);
    expect(b.body.duplicate).toBe(true);
    expect(toolCalls(s, "fetch_logs")).toBe(1);
    expect((await s.snap("sre-1")).outbox).toHaveLength(1);
  });
});

describe("SRE-Guard end to end (tech domain)", () => {
  it("alert -> read-only investigation -> PR intercepted -> reject + memory -> resume -> new PR -> approve -> executed once", async () => {
    const s = stack("tech");
    const r = await s.event("sre-1", "webhook.sentry", SENTRY, SRE);
    expect(r.body).toMatchObject({ ok: true, status: "SLEEPING", waitOn: { type: "outbox" } });

    // intercepted: pending outbox, card pushed once, nothing happened in the outside world
    const [ob1] = await s.pendingOutbox("sre-1");
    expect(ob1).toMatchObject({ tool: "git_create_pr", status: "PENDING" });
    expect(s.pushes).toBe(1);
    expect(world(s)).toHaveLength(0);
    expect(ob1.args.title).not.toContain("["); // no team rule yet
    expect(ob1.args.diff).not.toContain("service.test.ts");
    expect(toolCalls(s, "fetch_logs")).toBe(1);
    expect(toolCalls(s, "read_file")).toBe(1);

    // reject with correction, do NOT auto-wake
    const rej = await s.decide(ob1.id, "REJECTED", { requestId: "reject-receipt", note: "必须补单元测试并带工单号", resume: false });
    expect(rej.body).toMatchObject({ ok: true, decisionStatus: "REJECTED", status: "SLEEPING", waitOn: { type: "external", ref: "resume" } });
    const receipt = await s.decide(ob1.id, "REJECTED", { requestId: "reject-receipt" });
    expect(receipt.body).toMatchObject({ ok: true, duplicate: true, decisionStatus: "REJECTED", status: "SLEEPING" });
    expect((await s.pendingOutbox("sre-1"))).toHaveLength(0);

    // write the rule into memory, then Resume
    await s.event("sre-1", "memory.set", { key: "pr_rules", value: "修复类 PR 必须补回归单元测试，标题带工单号 SHOP-1234", actor: "zhang" }, { source: "console" });
    const res = await s.event("sre-1", "console.resume", { actor: "zhang" }, { source: "console" });
    expect(res.body.status).toBe("SLEEPING");

    // second proposal, built from memory WITHOUT re-investigating
    const [ob2] = await s.pendingOutbox("sre-1");
    expect(ob2.id).not.toBe(ob1.id);
    expect(ob2.args.title).toContain("[SHOP-1234]");
    expect(ob2.args.diff).toContain("service.test.ts");
    expect(ob2.args.body).toContain("必须补单元测试并带工单号");
    expect(toolCalls(s, "fetch_logs")).toBe(1); // not re-run
    expect(toolCalls(s, "read_file")).toBe(1);
    expect(world(s)).toHaveLength(0);
    expect(s.pushes).toBe(2);

    // approve -> executes through the proxy exactly once
    const ok = await s.decide(ob2.id, "APPROVED");
    expect(ok.body).toMatchObject({ ok: true, decisionStatus: "APPROVED", status: "DONE" });
    expect(world(s)).toHaveLength(1);
    expect(world(s)[0].payload.title).toContain("[SHOP-1234]");
    expect(world(s)[0].idem_key).toBe(`sre-1:${ob2.callId}`);

    // replaying the approval changes nothing
    const again = await s.decide(ob2.id, "APPROVED", { requestId: "dup-approve" });
    expect(again.body.ok).toBe(false);
    expect(world(s)).toHaveLength(1);

    const snap = await s.snap("sre-1");
    expect(snap.task.status).toBe("DONE");
    expect(snap.auditIntact).toBe(true);
    expect(snap.memory.pr_rules).toContain("SHOP-1234");
  });

  it("the agent host cannot bypass the gate: missing / forged approval proofs never reach the world", async () => {
    const s = stack("tech");
    await s.event("sre-1", "webhook.sentry", SENTRY, SRE);
    const [ob] = await s.pendingOutbox("sre-1");

    const noProof = await s.decide(ob.id, "APPROVED", { proof: null });
    expect(noProof.body).toMatchObject({ ok: false, error: "MISSING_APPROVAL_PROOF" });
    expect(world(s)).toHaveLength(0);

    const forged = approvalProof("guessed-secret", { domain: "tech", taskId: "sre-1", outboxId: ob.id, tool: "git_create_pr", args: ob.args });
    const r = await s.decide(ob.id, "APPROVED", { proof: forged, requestId: "forged" });
    expect(r.body.ok).toBe(true); // kernel accepts the event (it can't verify)…
    expect(world(s)).toHaveLength(0); // …but the proxy refuses to act
    const snap = await s.snap("sre-1");
    const eff = snap.effects.find((e: any) => e.tool === "git_create_pr");
    expect(eff.state).toBe("ERROR");
    expect(snap.transcript.find((t: any) => t.kind === "tool_result" && t.callId === eff.callId).payload.error).toContain("APPROVAL_INVALID");
  });

  it("a task left RUNNING by a crash is resumed by recoverAll()", async () => {
    const s = stack("tech");
    // simulate: event committed to the task file, process died before running the agent
    const k = Kernel.create(s.dataDir, { taskId: "sre-9", domain: "tech", template: "sre-guard" }, { registry: buildRegistry("tech", { proxyUrl: "x", hostToken: "x" }), model: { next: async () => ({ finish: "done" }) } });
    k.deliver({ requestId: "r0", source: "webhook", type: "webhook.sentry", payload: SENTRY });
    k.close();
    expect((await s.call("/tasks")).body.tasks[0].status).toBe("RUNNING");
    expect(await s.host.recoverAll()).toEqual(["sre-9"]);
    const snap = await s.snap("sre-9");
    expect(snap.task.status).toBe("SLEEPING");
    expect(snap.outbox).toHaveLength(1);
  });
});

describe("AP-Reconciler end to end (finance domain)", () => {
  const start = async (s: ReturnType<typeof stack>) => {
    const r = await s.event("ap-1", "im.message", { sender: "李敏", text: FIN_TEXT, conversationId: "cid" }, { source: "dingtalk", ...AP });
    expect(r.body.status).toBe("SLEEPING");
    const [ob] = await s.pendingOutbox("ap-1");
    return ob;
  };

  it("extracts fields, checks PO + vendor, drafts an inquiry that is intercepted", async () => {
    const s = stack("finance");
    const ob = await start(s);
    expect(toolCalls(s, "get_purchase_order")).toBe(1);
    expect(toolCalls(s, "lookup_vendor")).toBe(1);
    expect(ob).toMatchObject({ tool: "dingtalk_send_message" });
    expect(ob.args.to).toBe("ext_laozhou");
    expect(ob.args.text).toContain("320");
    expect(ob.args.text).toContain("PO-2026-0417");
    expect(world(s)).toHaveLength(0);
    expect(s.timer.list()).toHaveLength(0); // no timer before the approval
  });

  it("approve -> message sent -> 72h timer armed -> SLEEPING on the timer", async () => {
    const s = stack("finance");
    const ob = await start(s);
    const r = await s.decide(ob.id, "APPROVED");
    expect(r.body).toMatchObject({ ok: true, status: "SLEEPING", waitOn: { type: "timer" } });
    expect(world(s).filter((e: any) => e.system === "dingtalk")).toHaveLength(1);
    const [t] = s.timer.list();
    expect(t).toMatchObject({ status: "ARMED", taskId: "ap-1", domain: "finance" });
    expect(t!.fireAt - s.timer.now()).toBeGreaterThan(71.9 * 3600_000);
    expect(t!.fireAt - s.timer.now()).toBeLessThanOrEqual(72 * 3600_000);
  });

  it("fast-forward 72h -> timer wakes the task -> reminder intercepted -> approve; then vendor reply without a rule asks for a ruling; rule + Resume -> PENDING_BOOKING with evidence", async () => {
    const s = stack("finance");
    const ob = await start(s);
    await s.decide(ob.id, "APPROVED");

    const adv = await s.timer.advance(72 * 3600_000);
    expect(adv.fired).toHaveLength(1);
    let snap = await s.snap("ap-1");
    expect(snap.task.status).toBe("SLEEPING");
    const [rem] = await s.pendingOutbox("ap-1");
    expect(rem.args.text).toContain("72 小时");
    expect(world(s).filter((e: any) => e.system === "dingtalk")).toHaveLength(1); // reminder NOT sent yet

    await s.decide(rem.id, "APPROVED");
    expect(world(s).filter((e: any) => e.system === "dingtalk")).toHaveLength(2);

    // vendor replies; there is no rule yet -> agent must not push through
    const reply = "差额 320 元：305 元运费（采购单约定运费实报实销）+ 15 元包装费";
    await s.event("ap-1", "vendor.reply", { from: "老周", text: reply }, { source: "console" });
    snap = await s.snap("ap-1");
    expect(snap.task).toMatchObject({ status: "SLEEPING", waitOn: { type: "external", ref: "ruling" } });
    expect(snap.business.case).toBeUndefined();
    const ask = [...snap.transcript].reverse().find((t: any) => t.kind === "assistant");
    expect(ask.payload.content).toContain("15");
    expect(ask.payload.content).toContain("人工裁定");

    // human adds the rule in the memory panel and resumes
    await s.event("ap-1", "memory.set", { key: "ap_rule_small_fees", value: "20 元以内杂费直接放行", actor: "zhang" }, { source: "console" });
    expect((await s.snap("ap-1")).task.status).toBe("SLEEPING"); // memory edit alone does not wake
    const done = await s.event("ap-1", "console.resume", { actor: "zhang" }, { source: "console" });
    expect(done.body.status).toBe("DONE");

    snap = await s.snap("ap-1");
    expect(snap.business.case.status).toBe("PENDING_BOOKING");
    const ev: string[] = snap.business.case.evidence;
    expect(ev.join("\n")).toContain("PO-2026-0417");
    expect(ev.join("\n")).toContain("命中团队规则");
    expect(ev.join("\n")).toContain("ap_rule_small_fees");
    expect(ev.join("\n")).toContain("供应商回复");
    expect(snap.auditIntact).toBe(true);
    const finalMsg = [...snap.transcript].reverse().find((t: any) => t.kind === "assistant");
    expect(finalMsg.payload.content).toContain("证据链");
  });

  it("vendor replies BEFORE 72h: the pending timer is cancelled, and the 72h mark later does nothing", async () => {
    const s = stack("finance");
    const ob = await start(s);
    await s.decide(ob.id, "APPROVED");
    await s.event("ap-1", "memory.set", { key: "r", value: "20 元以内杂费直接放行", actor: "zhang" }, { source: "console" });
    const r = await s.event("ap-1", "vendor.reply", { from: "老周", text: "差额 320 元：305 元运费 + 15 元包装费" }, { source: "console" });
    expect(r.body.status).toBe("DONE");
    expect(s.timer.list()[0]!.status).toBe("CANCELLED");
    expect((await s.timer.advance(72 * 3600_000)).fired).toHaveLength(0);
  });

  it("a partial explanation leaves an unexplained remainder -> escalates even with a permissive rule", async () => {
    const s = stack("finance");
    const ob = await start(s);
    await s.decide(ob.id, "APPROVED");
    await s.event("ap-1", "memory.set", { key: "r", value: "20 元以内杂费直接放行", actor: "zhang" }, { source: "console" });
    const r = await s.event("ap-1", "vendor.reply", { from: "老周", text: "多收了 15 元包装费" }, { source: "console" });
    expect(r.body.status).toBe("SLEEPING");
    const snap = await s.snap("ap-1");
    expect(snap.business.case).toBeUndefined();
    expect([...snap.transcript].reverse().find((t: any) => t.kind === "assistant").payload.content).toContain("305");
  });

  it("a rejected inquiry is redrafted with the reviewer's note (second card, nothing sent)", async () => {
    const s = stack("finance");
    const ob = await start(s);
    await s.decide(ob.id, "REJECTED", { note: "语气太硬，请客气一点并附采购单截图" });
    const [ob2] = await s.pendingOutbox("ap-1");
    expect(ob2.id).not.toBe(ob.id);
    expect(ob2.args.text).toContain("语气太硬");
    expect(world(s)).toHaveLength(0);
  });
});

describe("domain isolation & secrets", () => {
  it("the host refuses to boot with business secrets in its environment", () => {
    expect(() => assertNoBusinessSecrets({ PATH: "/bin", HOST_TOKEN: "x", LLM_API_KEY: "k" })).not.toThrow();
    expect(() => assertNoBusinessSecrets({ ERP_API_KEY: "x" })).toThrow(/ERP_API_KEY/);
    expect(() => assertNoBusinessSecrets({ APPROVAL_SECRET: "x" })).toThrow(/APPROVAL_SECRET/);
    expect(() => assertNoBusinessSecrets({ VAULT_ADDR: "x" })).toThrow(/VAULT_ADDR/);
    expect(() => assertNoBusinessSecrets({ HOST_TOKEN_MASTER_SECRET: "x" })).toThrow(/HOST_TOKEN_MASTER_SECRET/);
    expect(() => assertNoBusinessSecrets({ SENTRY_WEBHOOK_SECRET: "x" })).toThrow(/SENTRY_WEBHOOK_SECRET/);
  });
  it("finance toolset has no code-exec tool; tech and finance toolsets are disjoint in write tools", () => {
    const cfg = { proxyUrl: "x", hostToken: "x" };
    const fin = buildRegistry("finance", cfg).list().map((t) => t.name);
    const tech = buildRegistry("tech", cfg).list().map((t) => t.name);
    expect(fin.filter((n) => /shell|exec|bash|code|python/.test(n))).toEqual([]);
    expect(fin.filter((n) => tech.includes(n))).toEqual([]);
    for (const n of ["git_create_pr"]) expect(buildRegistry("tech", cfg).get(n)).toMatchObject({ risk: "write", replay: "unsafe" });
    for (const n of ["dingtalk_send_message", "erp_post_writeoff"]) expect(buildRegistry("finance", cfg).get(n)).toMatchObject({ risk: "write", replay: "unsafe" });
    expect(buildRegistry("tech", cfg).get("fetch_logs")).toMatchObject({ risk: "read", replay: "safe" });
  });
  it("task files of the two domains live in separate directories", async () => {
    const t = stack("tech");
    await t.event("sre-1", "webhook.sentry", SENTRY, SRE);
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(t.dataDir)).toEqual(["tech"]);
    const f = stack("finance");
    await f.event("ap-1", "im.message", { text: FIN_TEXT }, AP);
    expect(readdirSync(f.dataDir)).toEqual(["finance"]);
  });
  it("host token is the only credential the host presents to the proxy", async () => {
    const s = stack("tech");
    await s.event("sre-1", "webhook.sentry", SENTRY, SRE);
    expect(new Set(s.proxyDb.callLog().map((l: any) => l.caller))).toEqual(new Set(["host-tech"]));
  });
});

describe("host without gateway reachable", () => {
  it("card push failure does not lose the approval: the unsent card is flushed on the next wake", async () => {
    let down = true;
    const s = stack("tech");
    const orig = s.approvals.set.bind(s.approvals);
    s.approvals.set = ((k: any, v: any) => { if (down) throw new Error("gateway down"); return orig(k, v); }) as any;
    await s.event("sre-1", "webhook.sentry", SENTRY, SRE);
    expect(s.approvals.size).toBe(0);
    expect((await s.pendingOutbox("sre-1"))[0].notifiedAt).toBeNull();
    down = false;
    await s.event("sre-1", "webhook.sentry", { ...SENTRY, event_id: "evt-2" }, {});
    expect(s.approvals.size).toBe(1);
    expect((await s.pendingOutbox("sre-1"))[0].notifiedAt).not.toBeNull();
  });
});

describe("proxyTool transient retry for replay:safe tools (R6-M1)", () => {
  it("retries 429 SANDBOX_BUSY and retryable 502 with the same Idempotency-Key until sandbox succeeds, without retrying terminal errors or unsafe writes", async () => {
    const db = new ProxyDb(":memory:");
    let orphanActive = true;
    let daemonOutage = true;
    const seenKeys: string[] = [];
    const sleeps: number[] = [];
    const sandbox = new SandboxRunner({
      db,
      driver: {
        async activeContainers() {
          if (orphanActive) {
            orphanActive = false;
            return ["orphan-1"];
          }
          return [];
        },
        async run(i) {
          if (daemonOutage) {
            daemonOutage = false;
            throw new ToolError("SANDBOX_HOST_ERROR", "daemon hiccup", 502, true);
          }
          return { containerId: i.containerId, candidateSha: "sha-reattached", changedFiles: ["src/a.ts"], diffSummary: "1 file", checksSummary: "ok", rounds: 1 };
        },
        async reattach(containerId) {
          if (daemonOutage) {
            daemonOutage = false;
            throw new ToolError("SANDBOX_HOST_ERROR", "daemon hiccup", 502, true);
          }
          return { containerId, candidateSha: "sha-reattached", changedFiles: ["src/a.ts"], diffSummary: "1 file", checksSummary: "ok", rounds: 1 };
        },
      },
    });
    const proxyApp = createProxyApp({ domain: "tech", db, approvalSecret: SECRET, callers: { [HOST_TOKEN]: { name: "host-tech" } }, sandbox });
    const fetchSpy = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seenKeys.push(req.headers.get("idempotency-key") ?? "");
      return proxyApp.fetch(req);
    }) as typeof fetch;

    const reg = buildRegistry("tech", { proxyUrl: "http://proxy-tech", hostToken: HOST_TOKEN, fetch: fetchSpy, sleep: async (ms) => { sleeps.push(ms); } });
    const sbTool = reg.get("sandbox_run_blueprint")!;
    const res = await sbTool.execute(
      { task_prompt: "fix", owned_paths: ["src/**"] },
      { taskId: "sre-1", domain: "tech", callId: "c1", idempotencyKey: "sre-1:c1", attempt: 1, setBusiness: () => {} },
    );
    expect(res).toMatchObject({ candidateSha: "sha-reattached", reattached: true });
    expect(seenKeys).toEqual(["sre-1:c1", "sre-1:c1", "sre-1:c1"]);
    expect(sleeps).toHaveLength(2);

    // Terminal 429 CHECK_FUSE_TRIPPED must not be retried.
    let fuseCalls = 0;
    const fuseReg = buildRegistry("tech", {
      proxyUrl: "http://proxy-tech",
      hostToken: HOST_TOKEN,
      sleep: async () => {},
      fetch: (async () => {
        fuseCalls++;
        return new Response(JSON.stringify({ ok: false, error: { code: "CHECK_FUSE_TRIPPED", message: "too many rounds" } }), { status: 429 });
      }) as typeof fetch,
    });
    await expect(
      fuseReg.get("sandbox_run_blueprint")!.execute({ task_prompt: "fix", owned_paths: ["src/**"] }, { taskId: "sre-1", domain: "tech", callId: "c2", idempotencyKey: "sre-1:c2", attempt: 1, setBusiness: () => {} }),
    ).rejects.toThrow(/CHECK_FUSE_TRIPPED/);
    expect(fuseCalls).toBe(1);

    // replay:"unsafe" write tool must never retry 502 or 429.
    let writeCalls = 0;
    const writeReg = buildRegistry("tech", {
      proxyUrl: "http://proxy-tech",
      hostToken: HOST_TOKEN,
      sleep: async () => {},
      fetch: (async () => {
        writeCalls++;
        return new Response(JSON.stringify({ ok: false, error: { code: "SANDBOX_HOST_ERROR", message: "boom", retryable: true } }), { status: 502 });
      }) as typeof fetch,
    });
    await expect(
      writeReg.get("git_create_pr")!.execute({ title: "t", branch: "b", diff: "d" }, { taskId: "sre-1", domain: "tech", callId: "c3", idempotencyKey: "sre-1:c3", attempt: 1, setBusiness: () => {} }),
    ).rejects.toThrow(/SANDBOX_HOST_ERROR/);
    expect(writeCalls).toBe(1);
  });
});
