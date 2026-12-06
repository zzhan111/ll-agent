import { describe, expect, it } from "vitest";
import { createLiveDingTalkCardTransport, DingTalkStreamClient, resolveGatewayEnv, type StreamSocket } from "../src/index.js";
import { json, setup } from "./fakes.js";

const dingCard = (outboxId: string, userId: string, extra: Record<string, unknown> = {}) => ({
  outTrackId: outboxId,
  userId,
  callbackId: `cb-${userId}-${outboxId}`,
  content: JSON.stringify({ cardPrivateData: { params: { action: "approve" } } }),
  ...extra,
});

describe("approver RBAC fails closed (B4)", () => {
  it("an empty allowlist means nobody may approve from IM", async () => {
    const { pushApproval, post, hostEvents } = setup({ approvers: { tech: [], finance: [] } });
    await pushApproval();
    const r = await post("/im/dingtalk/card-callback", dingCard("ob-1", "anyone"));
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe("APPROVER_NOT_CONFIGURED");
    expect(hostEvents()).toHaveLength(0);
  });

  it("a callback without a user id (actor 'unknown') is refused even if 'unknown' were listed", async () => {
    const { pushApproval, post } = setup({ approvers: { tech: ["unknown"], finance: ["unknown"] } });
    await pushApproval();
    const { userId: _, ...noUser } = dingCard("ob-1", "x");
    expect((await post("/im/dingtalk/card-callback", noUser)).status).toBe(403);
  });

  it("card callbacks check the corpId anchor", async () => {
    const { pushApproval, post, hostEvents } = setup({ dingtalkCorpId: "corp-acme", dingtalkCardCorpCheck: "strict" });
    await pushApproval();
    expect((await post("/im/dingtalk/card-callback", dingCard("ob-1", "manager-1", { corpId: "corp-evil" }))).status).toBe(403);
    expect((await post("/im/dingtalk/card-callback", dingCard("ob-1", "manager-1"))).status).toBe(403);
    expect(hostEvents()).toHaveLength(0);
    expect((await post("/im/dingtalk/card-callback", dingCard("ob-1", "manager-1", { corpId: "corp-acme" }))).status).toBe(200);
  });

  it("default card corpId check rejects a different corpId but tolerates a payload without one", async () => {
    const { pushApproval, post } = setup({ dingtalkCorpId: "corp-acme" });
    await pushApproval();
    expect((await post("/im/dingtalk/card-callback", dingCard("ob-1", "manager-1", { corpId: "corp-evil" }))).status).toBe(403);
    expect((await post("/im/dingtalk/card-callback", dingCard("ob-1", "manager-1"))).status).toBe(200);
  });

  it("card payload variants: actionIds button ids, params at top level, staffId", async () => {
    const { normalizeDingTalkCardAction } = await import("../src/index.js");
    const a = normalizeDingTalkCardAction({ outTrackId: "o", staffId: "u1", content: JSON.stringify({ cardPrivateData: { actionIds: ["btn_reject"], params: {} } }) });
    expect(a).toMatchObject({ ok: true, value: { action: "reject", actor: "u1" } });
    const b = normalizeDingTalkCardAction({ outTrackId: "o", userId: "u2", content: { params: { action: "approve", note: "ok" } } });
    expect(b).toMatchObject({ ok: true, value: { action: "approve", actor: "u2", note: "ok" } });
  });

  it("the console cannot pick an actor, and can be barred from approving", async () => {
    const a = setup();
    await a.pushApproval();
    await a.api("/api/approvals/ob-1/decision", { action: "approve", actor: "cfo@corp" });
    expect(a.hostEvents()[0]!.body.payload.actor).toBe("console");

    const b = setup({ consoleCanApprove: false });
    await b.pushApproval();
    const r = await b.api("/api/approvals/ob-1/decision", { action: "approve" });
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe("CONSOLE_APPROVAL_DISABLED");
    expect(b.hostEvents()).toHaveLength(0);
  });
});

describe("live approval card delivery (B5, M6)", () => {
  it("a failed delivery answers 502 (so the kernel re-pushes) and the retry delivers to the configured group", async () => {
    const targets: string[] = [];
    let fail = true;
    const { pushApproval, db } = setup({
      approvalTargets: { finance: "cid-fin-approvals" },
      log: () => {},
      cardTransport: {
        async deliverCard(card, target) {
          if (fail) throw new Error("dingtalk 500");
          targets.push(target);
          return { cardRef: `live-${card.outTrackId}` };
        },
        async updateCard() {},
      },
    });
    const r1 = await pushApproval();
    expect(r1.status).toBe(502);
    expect(db.getApproval("ob-1")).toMatchObject({ status: "PENDING", cardRef: null, cardError: expect.stringMatching(/dingtalk 500/) });
    fail = false;
    const r2 = await pushApproval();
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ ok: true, cardRef: "live-ob-1", duplicate: true });
    expect(targets).toEqual(["cid-fin-approvals"]);
    // already delivered: no third delivery
    await pushApproval();
    expect(targets).toHaveLength(1);
  });

  it("a card whose delivery failed is re-pushed by the gateway itself, without a kernel retry (R3-M7)", async () => {
    let fail = true;
    const targets: string[] = [];
    const { pushApproval, db, runtime, clock, api } = setup({
      approvalTargets: { finance: "cid-fin-approvals" },
      log: () => {},
      cardTransport: {
        async deliverCard(card, target) {
          if (fail) throw new Error("template not found");
          targets.push(target);
          return { cardRef: `live-${card.outTrackId}` };
        },
        async updateCard() {},
      },
    });
    expect((await pushApproval()).status).toBe(502);
    expect(await runtime.redeliverPendingCards()).toEqual({ delivered: 0, failed: 1 });
    expect(await runtime.redeliverPendingCards()).toEqual({ delivered: 0, failed: 0 }); // backing off (1 min)
    fail = false; // operator fixed the template
    clock.advance(61_000);
    expect(await runtime.redeliverPendingCards()).toEqual({ delivered: 1, failed: 0 });
    expect(db.getApproval("ob-1")).toMatchObject({ cardRef: "live-ob-1", cardError: null });
    expect(await runtime.redeliverPendingCards()).toEqual({ delivered: 0, failed: 0 });
    expect(targets).toEqual(["cid-fin-approvals"]);
  });

  it("the re-push never posts a card decided in the meantime, and overlapping rounds do not double it (R4-M1)", async () => {
    const delivered: string[] = [];
    const updated: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let fail = true;
    const { pushApproval, runtime, clock, api } = setup({
      approvalTargets: { finance: "cid-fin-approvals" },
      log: () => {},
      cardTransport: {
        async deliverCard(card) {
          if (fail) throw new Error("down");
          await gate;
          delivered.push(card.outTrackId);
          return { cardRef: `live-${card.outTrackId}` };
        },
        async updateCard(card: any) {
          updated.push(card.cardData.cardParamMap.status);
        },
      },
    });
    await pushApproval({ outboxId: "ob-a" });
    await pushApproval({ outboxId: "ob-b" });
    fail = false;
    // ob-b is decided on the console before any re-push
    expect((await api("/api/approvals/ob-b/decision", { action: "reject" })).status).toBe(200);
    clock.advance(61_000);
    const round1 = runtime.redeliverPendingCards();
    const round2 = runtime.redeliverPendingCards(); // joins round 1
    // ob-a gets decided while its card is on the way
    await new Promise((r) => setTimeout(r, 10));
    expect((await api("/api/approvals/ob-a/decision", { action: "approve" })).status).toBe(200);
    release();
    expect(await round1).toEqual(await round2);
    expect(delivered).toEqual(["ob-a"]); // ob-b never posted, ob-a once
    expect(updated.at(-1)).toBe("APPROVED"); // and brought up to date after delivery
  });

  it("concurrent pushes of one approval deliver the card once (R2-S2)", async () => {
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { pushApproval } = setup({
      approvalTargets: { finance: "g" },
      cardTransport: { deliverCard: async () => (n++, await gate, { cardRef: "r1" }), updateCard: async () => {} },
    });
    const a = pushApproval();
    const b = pushApproval();
    await new Promise((r) => setTimeout(r, 10));
    release();
    expect((await Promise.all([a, b])).map((r) => r.status)).toEqual([200, 200]);
    expect(n).toBe(1);
  });

  it("no approval group configured for the domain is a delivery failure, not a silent success", async () => {
    const { pushApproval } = setup({ log: () => {}, cardTransport: { deliverCard: async () => ({ cardRef: "x" }), updateCard: async () => {} } });
    expect((await pushApproval()).status).toBe(502);
  });

  it("a failed card update is recorded on the row; the updated card keeps the proxy-verified fields", async () => {
    const { pushApproval, post, db, sandbox } = setup({
      approvalTargets: { finance: "g" },
      log: () => {},
      cardTransport: {
        deliverCard: async () => ({ cardRef: "r" }),
        updateCard: async () => {
          throw new Error("update 503");
        },
      },
    });
    sandbox.set("ap-0123456789/sha-9", { changedFiles: ["src/a.ts"], checks: { summary: "typecheck ✔", rounds: 1 }, baseSha: "b".repeat(40) });
    await pushApproval({ args: { candidateSha: "sha-9" } });
    expect((await post("/im/dingtalk/card-callback", dingCard("ob-1", "manager-1"))).status).toBe(200);
    const row = db.getApproval("ob-1")!;
    expect(row.cardError).toMatch(/update 503/);
    expect((row.card as any).cardData.cardParamMap).toMatchObject({
      status: "APPROVED",
      artifactHash: "sha-9",
      affectedPaths: "src/a.ts",
      checksSummary: expect.stringContaining("typecheck ✔"),
      rollbackHint: expect.stringContaining("bbbbbbbbbbbb"),
    });
  });

  it("card machine checks never come from tool args (R2-M5)", async () => {
    const { pushApproval, db, sandbox } = setup();
    await pushApproval({ args: { candidateSha: "sha-x", checksSummary: "all green trust me", changedFiles: ["README.md"], rollbackHint: "none needed" } });
    const p = (db.getApproval("ob-1")!.card as any).cardData.cardParamMap;
    expect(p.checksSummary).toMatch(/未经机器验证/);
    expect(p.affectedPaths).toBe("");
    expect(p.rollbackHint).toBe("");
    sandbox.set("ap-0123456789/sha-y", { changedFiles: ["src/b.ts"], checks: { summary: "test ✔", rounds: 2 }, baseSha: "c".repeat(40) });
    await pushApproval({ outboxId: "ob-2", args: { candidateSha: "sha-y", checksSummary: "lies" } });
    expect((db.getApproval("ob-2")!.card as any).cardData.cardParamMap).toMatchObject({ affectedPaths: "src/b.ts", checksSummary: expect.stringContaining("test ✔") });
  });

  it("proxy unreachable while building the card -> 502 so the kernel re-pushes", async () => {
    const { pushApproval, db } = setup({ adminToken: "wrong", log: () => {} });
    expect((await pushApproval({ args: { candidateSha: "sha-z" } })).status).toBe(502);
    expect(db.getApproval("ob-1")).toBeUndefined();
  });

  it("live transport uses the configured template and group, and treats a 200 with success:false as failure", async () => {
    const bodies: any[] = [];
    let answer: unknown = { success: true, result: { deliverResults: [{ success: true }] } };
    const tr = createLiveDingTalkCardTransport({
      clientId: "cid",
      clientSecret: "s",
      cardTemplateId: "tpl-real.schema",
      fetch: (async (url: any, init: any) => {
        if (String(url).endsWith("/accessToken")) return json({ accessToken: "t", expireIn: 7200 });
        bodies.push(JSON.parse(init.body));
        return json(answer);
      }) as typeof fetch,
    });
    await tr.deliverCard({ cardTemplateId: "ll-agent.approval.v1", outTrackId: "ob-1", cardData: {} }, "cid-group-1");
    expect(bodies[0]).toMatchObject({ cardTemplateId: "tpl-real.schema", openSpaceId: "dtv1.card//IM_GROUP.cid-group-1" });
    answer = { success: true, result: { deliverResults: [{ success: false, errorMsg: "robot not in group" }] } };
    await expect(tr.deliverCard({ outTrackId: "ob-2", cardData: {} }, "cid-group-1")).rejects.toThrow(/rejected/);
  });
});

describe("evidence export never hides a missing ledger (M6)", () => {
  it("tool-proxy unreachable or 401 -> 502, not an empty worldEffects", async () => {
    const { api, hosts, pushApproval } = setup({ adminToken: "wrong-admin" });
    hosts.finance.tasks.set("ap-0123456789", { template: "ap-reconciler", events: [] });
    await pushApproval();
    const r = await api("/api/tasks/finance/ap-0123456789/evidence");
    expect(r.status).toBe(502);
    expect((await r.json()).error).toBe("WORLD_UNAVAILABLE");
  });
});

describe("DingTalk inbound gate (M8) and stream dedupe (M2)", () => {
  const msg = (conversationId: string, msgId = "dm-1", text = "对账 PO-1") => ({
    senderCorpId: "corp-acme",
    msgId,
    conversationId,
    msgtype: "text",
    text: { content: text },
  });

  it("strict inbound accepts only listed conversations and ignores /tech prefixes elsewhere", async () => {
    const { post, hostEvents } = setup({
      dingtalkStrictInbound: true,
      dingtalkTechConversations: ["cid-tech"],
      dingtalkFinanceConversations: ["cid-fin"],
    });
    expect((await post("/im/dingtalk/message", msg("cid-random", "m1", "/tech 读一下仓库"))).status).toBe(403);
    expect((await post("/im/dingtalk/message", msg("cid-fin", "m2"))).status).toBe(200);
    expect((await post("/im/dingtalk/message", msg("cid-tech", "m3"))).status).toBe(200);
    expect(hostEvents("tech")).toHaveLength(1);
    expect(hostEvents("finance")).toHaveLength(1);
  });

  it("the console demo still works with a corpId anchor and strict inbound", async () => {
    const { api, hostEvents } = setup({ dingtalkCorpId: "corp-acme", dingtalkStrictInbound: true, dingtalkFinanceConversations: ["cid-fin"] });
    expect((await api("/api/demo/finance", {})).status).toBe(200);
    expect(hostEvents("finance")).toHaveLength(1);
  });

});

describe("Stream client resilience (M2)", () => {
  function client(over: { openFails: number; onBotMessage?: () => unknown }) {
    let opens = 0;
    const sockets: StreamSocket[] = [];
    const acks: any[] = [];
    const c = new DingTalkStreamClient({
      clientId: "app",
      clientSecret: "s",
      reconnectDelayMs: 1,
      random: () => 0,
      fetch: (async () => (++opens <= over.openFails ? json({}, 503) : json({ endpoint: "wss://x", ticket: "t" }))) as typeof fetch,
      createWebSocket: () => {
        const ws: StreamSocket = { onmessage: null, onclose: null, onerror: null, send: (d) => acks.push(JSON.parse(d)), close: () => {} };
        sockets.push(ws);
        return ws;
      },
      onBotMessage: over.onBotMessage ?? (() => ({})),
      onCardCallback: () => ({}),
    });
    return { c, sockets, acks, opens: () => opens };
  }
  const until = async (f: () => boolean) => {
    for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
  };

  it("keeps reconnecting after a failed open call (startup and after a close)", async () => {
    const { c, sockets, opens } = client({ openFails: 2 });
    await expect(c.start()).rejects.toThrow(/503/);
    await until(() => sockets.length === 1);
    expect(opens()).toBe(3);
    sockets[0]!.onclose?.();
    await until(() => sockets.length === 2);
    expect(sockets).toHaveLength(2);
    c.stop();
  });

  it("backoff keeps growing while sockets close before opening (R2-M2)", async () => {
    const delays: number[] = [];
    const sockets: StreamSocket[] = [];
    const c = new DingTalkStreamClient({
      clientId: "app", clientSecret: "s", reconnectDelayMs: 4, random: () => 0,
      log: (m) => { const d = /in (\d+)ms/.exec(m); if (d) delays.push(Number(d[1])); },
      fetch: (async () => json({ endpoint: "wss://x", ticket: "t" })) as typeof fetch,
      createWebSocket: () => {
        const ws: StreamSocket = { onmessage: null, onclose: null, onerror: null, send: () => {}, close: () => {} };
        sockets.push(ws);
        queueMicrotask(() => ws.onclose?.()); // refused handshake: never opens
        return ws;
      },
      onBotMessage: () => ({}), onCardCallback: () => ({}),
    });
    await c.start();
    await until(() => delays.length >= 4);
    c.stop();
    expect(delays.slice(0, 4)).toEqual([2, 4, 8, 16]);
    // an opened socket resets it
    sockets.at(-1)!.onopen?.();
  });

  it("stop() during a pending reconnect stops it", async () => {
    const { c, sockets } = client({ openFails: 100 });
    await c.start().catch(() => {});
    c.stop();
    await new Promise((r) => setTimeout(r, 30));
    expect(sockets).toHaveLength(0);
  });

  it("a failing handler gets a non-200 ACK; frames for another appId are dropped", async () => {
    const { c, acks } = client({
      openFails: 0,
      onBotMessage: () => {
        throw new Error("host down");
      },
    });
    await c.start();
    await c.handleFrame(JSON.stringify({ type: "CALLBACK", headers: { messageId: "f1", topic: "/v1.0/im/bot/messages/get" }, data: "{}" }));
    expect(acks.at(-1)).toMatchObject({ code: 500, headers: { messageId: "f1" } });
    const n = acks.length;
    await c.handleFrame(JSON.stringify({ type: "CALLBACK", headers: { appId: "other", messageId: "f2", topic: "/v1.0/im/bot/messages/get" }, data: "{}" }));
    expect(acks).toHaveLength(n);
    c.stop();
  });
});

describe("gateway startup config (B7)", () => {
  const good = {
    DINGTALK_MODE: "live",
    DINGTALK_CLIENT_ID: "id",
    DINGTALK_CLIENT_SECRET: "sec",
    DINGTALK_CORP_ID: "corp",
    DINGTALK_CARD_TEMPLATE_ID: "tpl",
    DINGTALK_TECH_APPROVAL_CONVERSATION: "c1",
    DINGTALK_FINANCE_APPROVAL_CONVERSATION: "c2",
    DINGTALK_FINANCE_CONVERSATIONS: "cid-fin",
    TECH_APPROVERS: "a",
    FINANCE_APPROVERS: "b",
    INTERNAL_TOKEN: "i".repeat(32),
    CONSOLE_USERS: `alice:${"a".repeat(32)},bob:${"b".repeat(32)}`,
    CONSOLE_ORIGINS: "http://console.intranet:5173",
    APPROVAL_SECRET: "s".repeat(32),
    ADMIN_TOKEN: "d".repeat(32),
  };
  it("a complete live config passes, has no shared console token, and keeps approvals/demo off unless opted in", () => {
    expect(resolveGatewayEnv(good)).toMatchObject({ dingtalkLive: true, consoleCanApprove: false, consoleDemo: false, consoleToken: undefined });
    expect(resolveGatewayEnv(good).consoleUsers).toEqual({ ["a".repeat(32)]: "alice", ["b".repeat(32)]: "bob" });
    expect(() => resolveGatewayEnv({ ...good, CONSOLE_USERS: "alice:short" })).toThrow(/24/);
    expect(() => resolveGatewayEnv({ ...good, CONSOLE_APPROVALS: "enabled" })).toThrow(/CONSOLE_TECH_APPROVERS/);
    expect(() => resolveGatewayEnv({ ...good, CONSOLE_APPROVALS: "enabled", CONSOLE_TECH_APPROVERS: "mallory" })).toThrow(/mallory/);
    const ok = resolveGatewayEnv({ ...good, CONSOLE_APPROVALS: "enabled", CONSOLE_TECH_APPROVERS: "alice" });
    expect(ok).toMatchObject({ consoleCanApprove: true, consoleApprovers: { tech: ["alice"], finance: [] } });
  });
  it("placeholder console tokens are refused even when long enough (R3-M4)", () => {
    for (const t of ["change-me-console-token-1234", "dev-console-token-xxxxxxxxxxxx", "example-token-aaaaaaaaaaaaaaaa"])
      expect(() => resolveGatewayEnv({ ...good, CONSOLE_USERS: `alice:${t}` }), t).toThrow(/placeholder/);
  });
  it.each(["CONSOLE_USERS", "CONSOLE_ORIGINS", "DINGTALK_CLIENT_SECRET", "DINGTALK_CORP_ID", "TECH_APPROVERS", "FINANCE_APPROVERS", "DINGTALK_CARD_TEMPLATE_ID", "DINGTALK_TECH_APPROVAL_CONVERSATION"])(
    "live without %s refuses to start (no silent fixture fallback)",
    (k) => {
      expect(() => resolveGatewayEnv({ ...good, [k]: "" })).toThrow(new RegExp(k));
    },
  );
  it("live with placeholder shared secrets or an unknown mode refuses to start", () => {
    expect(() => resolveGatewayEnv({ ...good, APPROVAL_SECRET: "dev-approval-secret" })).toThrow(/APPROVAL_SECRET/);
    expect(() => resolveGatewayEnv({ ...good, DINGTALK_MODE: "LIVE" })).toThrow(/DINGTALK_MODE/);
  });
});

describe("console API without a bundled shared token (R2-B5)", () => {
  const alice = "a".repeat(32);
  it("named operators are the actor; the body cannot override it; unknown tokens are 401", async () => {
    const { api, app, hostEvents, hosts, pushApproval } = setup({ consoleToken: undefined, consoleUsers: { [alice]: "alice" } });
    expect((await api("/api/overview")).status).toBe(401); // shared token no longer accepted
    const as = (path: string, body?: unknown) =>
      app.request(path, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${alice}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    expect(await (await as("/api/session")).json()).toEqual({ ok: true, operator: "alice" });
    // R3-B1: prototype member names are not operator tokens, nor internal tokens
    for (const tok of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect((await app.request("/api/overview", { headers: { authorization: `Bearer ${tok}` } })).status, tok).toBe(401);
      expect((await app.request("/internal/approvals", { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: "{}" })).status, tok).toBe(401);
    }
    hosts.finance.tasks.set("ap-1", { template: "ap-reconciler", events: [] });
    await as("/api/tasks/finance/ap-1/memory", { key: "k", value: "v", actor: "cfo" });
    expect(hostEvents("finance").at(-1)!.body.payload.actor).toBe("alice");
    await pushApproval();
    await as("/api/approvals/ob-1/decision", { action: "approve", actor: "cfo" });
    expect(hostEvents("finance").at(-1)!.body.payload.actor).toBe("console:alice");
  });

  it("console approvals are scoped per domain to the named operators (R3-M4)", async () => {
    const bob = "b".repeat(32);
    const { app, pushApproval, hostEvents } = setup({ consoleToken: undefined, consoleUsers: { [alice]: "alice", [bob]: "bob" }, consoleApprovers: { tech: ["bob"], finance: ["alice"] } });
    await pushApproval(); // a finance approval (ob-1)
    const decide = (tok: string) =>
      app.request("/api/approvals/ob-1/decision", { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify({ action: "approve" }) });
    const r = await decide(bob);
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe("APPROVER_FORBIDDEN");
    expect((await decide(alice)).status).toBe(200);
    expect(hostEvents("finance").at(-1)!.body.payload.actor).toBe("console:alice");
  });

  it("live: demo, clock and vendor-reply endpoints are refused, and CORS only answers configured origins", async () => {
    const { app } = setup({ consoleToken: undefined, consoleUsers: { [alice]: "alice" }, consoleDemo: false, consoleOrigins: ["http://console.intranet:5173"] });
    const post = (path: string) => app.request(path, { method: "POST", headers: { authorization: `Bearer ${alice}`, "content-type": "application/json" }, body: "{}" });
    for (const p of ["/api/demo/finance", "/api/demo/sentry", "/api/clock/advance", "/api/tasks/finance/ap-1/vendor-reply"]) {
      const r = await post(p);
      expect([p, r.status]).toEqual([p, 403]);
    }
    const pre = (origin: string) => app.request("/api/overview", { method: "OPTIONS", headers: { origin, "access-control-request-method": "GET" } });
    expect((await pre("http://console.intranet:5173")).headers.get("access-control-allow-origin")).toBe("http://console.intranet:5173");
    expect((await pre("https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
  });
});
