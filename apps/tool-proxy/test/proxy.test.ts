import { approvalProof, canonicalJson, deriveDomainHostToken } from "@ll/durable-kernel";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createProxyApp, ProxyDb, ToolError, Vault, type Domain, type ProxyTool } from "../src/index.js";

const SECRET = "appr-secret";
const TOKEN = "host-token";

function setup(domain: Domain, over: Partial<Parameters<typeof createProxyApp>[0]> = {}) {
  const db = new ProxyDb(":memory:");
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms: number) => (t += ms) };
  const timerCalls: any[] = [];
  const app = createProxyApp({
    domain, db, approvalSecret: SECRET, adminToken: "adm", clock: clock.now,
    callers: { [TOKEN]: { name: "host" }, "limited": { name: "ro", allow: ["repo_search", "get_purchase_order"] } },
    timers: { async set(x) { timerCalls.push(x); return {}; } },
    ...over,
  });
  const call = (tool: string, args: any, h: Record<string, string> = {}, token = TOKEN) =>
    app.request(`/v1/tools/${tool}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-task-id": "t1", ...h },
      body: JSON.stringify({ args }),
    });
  const approved = (domainName: string, tool: string, args: any, outboxId = "ob1", proofOpts?: { now?: number; ttlMs?: number; expiresAt?: number }) => {
    const rawSha = args && typeof args === "object" ? (args as Record<string, unknown>).candidateSha : undefined;
    const artifactHash = typeof rawSha === "string" && rawSha.length > 0 ? rawSha : undefined;
    return {
      "x-outbox-id": outboxId,
      "x-approval-proof": approvalProof(
        SECRET,
        { domain: domainName, taskId: "t1", outboxId, tool, args, ...(artifactHash ? { artifactHash } : {}) },
        { now: clock.now(), ...proofOpts },
      ),
    };
  };
  return { app, db, call, approved, clock, timerCalls };
}
const PR = { title: "fix: guard coupon", branch: "fix/coupon", diff: "--- a\n+++ b" };

describe("auth & RBAC", () => {
  it("rejects missing/bad token (401) and logs it", async () => {
    const { call, db } = setup("tech");
    const r = await call("repo_search", { query: "x" }, {}, "nope");
    expect(r.status).toBe(401);
    expect(db.callLog().at(-1).outcome).toBe("UNAUTHENTICATED");
  });
  it("prototype member names are not tokens (R3-B1)", async () => {
    const { call, db, app } = setup("finance");
    for (const tok of ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
      const r = await call("lookup_vendor", { vendor: "x" }, {}, tok);
      expect(r.status, tok).toBe(401);
      expect(db.callLog().at(-1).outcome).toBe("UNAUTHENTICATED");
      for (const path of ["/v1/_world", "/v1/_sandbox/t1/abc"])
        expect((await app.request(path, { headers: { authorization: `Bearer ${tok}` } })).status, `${path} ${tok}`).toBe(401);
    }
    expect((await app.request("/v1/_world", { headers: { authorization: "Bearer adm" } })).status).toBe(200);
  });
  it("per-caller allowlist: forbidden tool -> 403", async () => {
    const { call } = setup("tech");
    expect((await call("repo_search", { query: "discount" }, {}, "limited")).status).toBe(200);
    expect((await call("fetch_logs", { service: "order-api" }, {}, "limited")).status).toBe(403);
  });
  it("validates required args (400)", async () => {
    const { call } = setup("tech");
    const r = await call("read_file", {});
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe("BAD_ARGS");
  });
});

describe("domain isolation", () => {
  it("tech proxy has no finance tools and finance proxy has no tech tools", async () => {
    const tech = setup("tech"), fin = setup("finance");
    expect((await tech.call("get_purchase_order", { po_id: "PO-2026-0417" })).status).toBe(404);
    expect((await fin.call("git_create_pr", PR)).status).toBe(404);
    expect((await fin.call("repo_search", { query: "x" })).status).toBe(404);
  });
  it("finance has no shell/exec tool at all (404), and cannot be given one", async () => {
    const { call } = setup("finance");
    for (const n of ["shell", "exec", "run_code", "bash"]) expect((await call(n, { cmd: "ls" })).status).toBe(404);
    const bad: ProxyTool = { name: "run_python", domain: "finance", risk: "read", required: [], tags: ["exec"], handler: () => 1 };
    expect(() => setup("finance", { extraTools: [bad] })).toThrow(/forbidden/);
    const wrong: ProxyTool = { name: "x", domain: "tech", risk: "read", required: [], handler: () => 1 };
    expect(() => setup("finance", { extraTools: [wrong] })).toThrow(/belongs to tech/);
  });
  it("cross-domain host tokens are rejected (tech token -> finance proxy, finance token -> tech proxy)", async () => {
    const techTok = deriveDomainHostToken("master-secret", "tech");
    const finTok = deriveDomainHostToken("master-secret", "finance");
    const tech = setup("tech", { callers: { [techTok]: { name: "host-tech" } } });
    const fin = setup("finance", { callers: { [finTok]: { name: "host-finance" } } });

    const r1 = await fin.call("get_purchase_order", { po_id: "PO-2026-0417" }, {}, techTok);
    expect(r1.status).toBe(403);
    expect((await r1.json()).error.code).toBe("DOMAIN_TOKEN_MISMATCH");
    expect(fin.db.callLog().at(-1).outcome).toBe("DOMAIN_TOKEN_MISMATCH");

    const r2 = await tech.call("repo_search", { query: "discount" }, {}, finTok);
    expect(r2.status).toBe(403);
    expect((await r2.json()).error.code).toBe("DOMAIN_TOKEN_MISMATCH");
    expect(tech.db.callLog().at(-1).outcome).toBe("DOMAIN_TOKEN_MISMATCH");

    // Distinct non-HKDF deployment tokens also cannot cross domains (401)
    expect((await fin.call("get_purchase_order", { po_id: "PO-2026-0417" }, {}, "plain-tech-token")).status).toBe(401);
    expect((await tech.call("repo_search", { query: "discount" }, {}, "plain-finance-token")).status).toBe(401);
    expect(fin.db.world()).toHaveLength(0);
    expect(tech.db.world()).toHaveLength(0);
  });
});

describe("read tools (mock business systems)", () => {
  it("tech: logs show the NPE; read_file returns the buggy source", async () => {
    const { call } = setup("tech");
    const logs = await (await call("fetch_logs", { service: "order-api" })).json();
    expect(logs.result.lines.join("\n")).toContain("reading 'discount'");
    const f = await (await call("read_file", { path: "src/orders/service.ts" })).json();
    expect(f.result.content).toContain("order.coupon.discount");
    expect((await call("read_file", { path: "nope.ts" })).status).toBe(404);
  });
  it("finance: purchase order lookup", async () => {
    const { call } = setup("finance");
    const r = await (await call("get_purchase_order", { po_id: "PO-2026-0417" })).json();
    expect(r.result.amount_cny).toBe(1280);
  });
});

describe("approval gate (write tools)", () => {
  it("no proof -> 403 APPROVAL_REQUIRED; nothing happens in the world", async () => {
    const { call, db } = setup("tech");
    const r = await call("git_create_pr", PR, { "idempotency-key": "k1" });
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe("APPROVAL_REQUIRED");
    expect(db.world()).toHaveLength(0);
  });
  it("proof for different args / other outbox / other domain secret -> 403 APPROVAL_INVALID", async () => {
    const { call, approved, db } = setup("tech");
    const other = approved("tech", "git_create_pr", { ...PR, diff: "evil" });
    expect((await call("git_create_pr", PR, { "idempotency-key": "k1", ...other })).status).toBe(403);
    const wrongOutbox = { ...approved("tech", "git_create_pr", PR, "ob1"), "x-outbox-id": "ob2" };
    expect((await call("git_create_pr", PR, { "idempotency-key": "k1", ...wrongOutbox })).status).toBe(403);
    const forged = { "x-outbox-id": "ob1", "x-approval-proof": approvalProof("guess", { domain: "tech", taskId: "t1", outboxId: "ob1", tool: "git_create_pr", args: PR }) };
    expect((await call("git_create_pr", PR, { "idempotency-key": "k1", ...forged })).status).toBe(403);
    expect(db.world()).toHaveLength(0);
  });
  it("valid proof -> PR created; finance proof cannot be replayed against tech", async () => {
    const { call, approved, db } = setup("tech");
    const r = await call("git_create_pr", PR, { "idempotency-key": "t1:w1", ...approved("tech", "git_create_pr", PR) });
    expect(r.status).toBe(200);
    expect((await r.json()).result.number).toBe(101);
    expect(db.world()).toHaveLength(1);
    const finProof = approved("finance", "git_create_pr", PR);
    expect((await call("git_create_pr", PR, { "idempotency-key": "k2", ...finProof })).status).toBe(403);
  });
  it("expired approval proof -> 403 APPROVAL_EXPIRED; tampered candidateSha -> 403 APPROVAL_INVALID", async () => {
    const { call, approved, clock, db } = setup("tech");
    const shortLived = approved("tech", "git_create_pr", PR, "ob-exp", { ttlMs: 1_000 });
    clock.advance(2_000);
    const expRes = await call("git_create_pr", PR, { "idempotency-key": "k-exp", ...shortLived });
    expect(expRes.status).toBe(403);
    expect((await expRes.json()).error.code).toBe("APPROVAL_EXPIRED");
    expect(db.callLog().at(-1).outcome).toBe("APPROVAL_EXPIRED");

    const prWithSha = { ...PR, candidateSha: "sha-good" };
    const shaHeaders = approved("tech", "git_create_pr", prWithSha, "ob-sha");
    const tamperedProof = approvalProof(SECRET, {
      domain: "tech", taskId: "t1", outboxId: "ob-sha", tool: "git_create_pr", args: prWithSha, artifactHash: "sha-other",
    }, { now: clock.now() });
    const badSha = await call("git_create_pr", prWithSha, { "idempotency-key": "k-sha", "x-outbox-id": shaHeaders["x-outbox-id"], "x-approval-proof": tamperedProof });
    expect(badSha.status).toBe(403);
    expect((await badSha.json()).error.code).toBe("APPROVAL_INVALID");
    expect(db.world()).toHaveLength(0);
  });
  it("finance write tools are gated the same way", async () => {
    const { call, approved, db } = setup("finance");
    const a = { to: "闲鱼回收商·老周", text: "请核实多出的 320 元" };
    expect((await call("dingtalk_send_message", a, { "idempotency-key": "k" })).status).toBe(403);
    expect((await call("dingtalk_send_message", a, { "idempotency-key": "k", ...approved("finance", "dingtalk_send_message", a) })).status).toBe(200);
    expect(db.world()[0]).toMatchObject({ system: "dingtalk", kind: "message" });
  });
});

describe("idempotency", () => {
  it("same key twice => one effect, identical body, Idempotent-Replay header", async () => {
    const { call, approved, db } = setup("tech");
    const h = { "idempotency-key": "t1:w1", ...approved("tech", "git_create_pr", PR) };
    const a = await call("git_create_pr", PR, h);
    const b = await call("git_create_pr", PR, h);
    expect(await b.json()).toEqual(await a.json());
    expect(a.headers.get("idempotent-replay")).toBeNull();
    expect(b.headers.get("idempotent-replay")).toBe("true");
    expect(db.world()).toHaveLength(1);
  });
  it("same key, different args => 422", async () => {
    const { call, approved } = setup("tech");
    await call("git_create_pr", PR, { "idempotency-key": "k", ...approved("tech", "git_create_pr", PR) });
    const p2 = { ...PR, title: "other" };
    const r = await call("git_create_pr", p2, { "idempotency-key": "k", ...approved("tech", "git_create_pr", p2) });
    expect(r.status).toBe(422);
  });
  it("write tool without Idempotency-Key is refused", async () => {
    const { call, approved } = setup("tech");
    const r = await call("git_create_pr", PR, approved("tech", "git_create_pr", PR));
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe("IDEMPOTENCY_REQUIRED");
  });
  it("concurrent in-flight => 409; after the timeout a dead attempt is re-run but the world still gets ONE effect", async () => {
    const { call, approved, db, clock } = setup("tech");
    const h = { "idempotency-key": "t1:w1", ...approved("tech", "git_create_pr", PR) };
    // simulate a proxy crash right after the world write, before the ledger was marked DONE
    db.db.prepare("INSERT INTO idem(key,tool,task_id,args_hash,status,started_at) VALUES ('t1:w1','git_create_pr','t1',?, 'IN_FLIGHT', ?)")
      .run(createHash("sha256").update(canonicalJson(PR)).digest("hex"), clock.now());
    db.record("t1:w1", "git", "pull_request", { number: 101 }, clock.now());
    expect((await call("git_create_pr", PR, h)).status).toBe(409);
    clock.advance(31_000);
    const r = await call("git_create_pr", PR, h);
    expect(r.status).toBe(200);
    expect(db.world()).toHaveLength(1);
  });
  it("deterministic tool errors are cached too", async () => {
    const { call, db } = setup("finance");
    const r1 = await call("get_purchase_order", { po_id: "PO-NOPE" }, { "idempotency-key": "e1" });
    const r2 = await call("get_purchase_order", { po_id: "PO-NOPE" }, { "idempotency-key": "e1" });
    expect(r1.status).toBe(404);
    expect(r2.headers.get("idempotent-replay")).toBe("true");
    expect(db.callLog().filter((l: any) => l.outcome === "REPLAY")).toHaveLength(1);
  });
});

describe("vault", () => {
  it("secrets never leave the proxy: a handler that echoes one is blocked", async () => {
    const vault = Vault.mock("tech");
    const leaky: ProxyTool = { name: "leak", domain: "tech", risk: "read", required: [], handler: () => ({ t: vault.get("GIT_TOKEN") }) };
    const { call, db } = setup("tech", { vault, extraTools: [leaky] });
    const r = await call("leak", {});
    expect(r.status).toBe(500);
    const text = await r.text();
    expect(text).not.toContain("ghp_mock");
    expect(db.callLog().at(-1).outcome).toBe("SECRET_LEAK_BLOCKED");
  });
  it("a missing secret fails loudly", async () => {
    const { call } = setup("tech", { vault: new Vault({}) });
    expect((await call("fetch_logs", { service: "order-api" })).status).toBe(500);
  });
});

describe("timer_set", () => {
  it("registers a timer whose id is the idempotency key", async () => {
    const { call, timerCalls } = setup("finance");
    const r = await call("timer_set", { delay_hours: 72, reason: "供应商未回复" }, { "idempotency-key": "t1:c9" });
    expect(r.status).toBe(200);
    expect(timerCalls).toEqual([{ timerId: "t1:c9", taskId: "t1", domain: "finance", delayMs: 72 * 3600_000, payload: { reason: "供应商未回复" } }]);
    await call("timer_set", { delay_hours: 72, reason: "供应商未回复" }, { "idempotency-key": "t1:c9" });
    expect(timerCalls).toHaveLength(1); // replayed from ledger
  });
  it("rejects absurd delays", async () => {
    const { call } = setup("finance");
    expect((await call("timer_set", { delay_hours: 100000 }, { "idempotency-key": "x" })).status).toBe(400);
  });
});

describe("admin", () => {
  it("/v1/_world needs the admin token", async () => {
    const { app } = setup("tech");
    expect((await app.request("/v1/_world")).status).toBe(401);
    expect((await app.request("/v1/_world", { headers: { authorization: "Bearer adm" } })).status).toBe(200);
  });
});
