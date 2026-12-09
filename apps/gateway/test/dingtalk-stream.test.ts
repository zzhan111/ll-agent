import Database from "better-sqlite3";
import { Kernel, ToolRegistry } from "@ll/durable-kernel";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createGatewayRuntime,
  createInboxWorker,
  createLiveDingTalkCardTransport,
  DingTalkStreamClient,
  GatewayDb,
  type StreamSocket,
} from "../src/index.js";
import { FakeHost, json, TOKENS, URLS } from "./fakes.js";

function setupRuntime(over: Parameters<typeof createGatewayRuntime>[0] extends infer C ? Partial<C> : never = {}) {
  const db = new GatewayDb(":memory:");
  const hosts = { tech: new FakeHost("tech"), finance: new FakeHost("finance") };
  let t = Date.now();
  const fakeFetch = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (url.origin === URLS.tech) return hosts.tech.handle(method, url.pathname, body);
    if (url.origin === URLS.finance) return hosts.finance.handle(method, url.pathname, body);
    if (url.origin === URLS.proxyTech || url.origin === URLS.proxyFinance) {
      return json({
        domain: url.origin === URLS.proxyTech ? "tech" : "finance",
        effects: [{ id: 1, idem_key: "ap-1:c1", system: "dingtalk", kind: "message", payload: { to: "vendor" } }],
        calls: [],
      });
    }
    return json({ ok: true });
  }) as typeof fetch;

  const runtime = createGatewayRuntime({
    db,
    hosts: { tech: { url: URLS.tech }, finance: { url: URLS.finance } },
    fetch: fakeFetch,
    internalToken: TOKENS.internal,
    consoleToken: TOKENS.console,
    approvalSecret: TOKENS.secret,
    timerUrl: URLS.timer,
    proxyUrls: { tech: URLS.proxyTech, finance: URLS.proxyFinance },
    adminToken: TOKENS.admin,
    clock: () => (t += 1),
    ...over,
  });
  return { runtime, db, hosts };
}

describe("DingTalk Stream outbound client & card transport", () => {
  it("opens outbound connection, ACKs ping, routes tech/finance messages, and dispatches card callbacks", async () => {
    const delivered: any[] = [];
    const updated: any[] = [];
    const { runtime, hosts } = setupRuntime({
      dingtalkCorpId: "corp-acme",
      dingtalkTechConversations: ["cid-tech-group"],
      approvers: { tech: ["tech-lead"], finance: ["fin-cfo"] },
      approvalTargets: { tech: "cid-tech-approvals", finance: "cid-fin-approvals" },
      cardTransport: {
        async deliverCard(card, toUser) {
          delivered.push({ card, toUser });
          return { cardRef: `stream-${card.outTrackId}` };
        },
        async updateCard(card) {
          updated.push(card);
        },
      },
    });

    let wsUrl = "";
    const sentFrames: any[] = [];
    const fakeWs: StreamSocket = {
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data) {
        sentFrames.push(JSON.parse(data));
      },
      close() {},
    };
    const stream = new DingTalkStreamClient({
      clientId: "app-key",
      clientSecret: "app-secret",
      apiBase: "https://dingtalk.internal",
      fetch: (async (url: any, init: any) => {
        expect(String(url)).toBe("https://dingtalk.internal/v1.0/gateway/connections/open");
        expect(JSON.parse(init.body)).toMatchObject({ clientId: "app-key", clientSecret: "app-secret" });
        return json({ endpoint: "wss://wss.dingtalk.internal/connect", ticket: "tk-1" });
      }) as typeof fetch,
      createWebSocket: (u) => {
        wsUrl = u;
        return fakeWs;
      },
      onBotMessage: async (payload, headers) => {
        await runtime.handleDingTalkStreamMessage(payload, headers.messageId);
      },
      onCardCallback: async (payload, headers) => {
        const r = await runtime.handleDingTalkStreamCard(payload, headers.messageId);
        return r.body;
      },
    });

    await stream.start();
    expect(wsUrl).toBe("wss://wss.dingtalk.internal/connect?ticket=tk-1");

    // 1. Ping frame
    await stream.handleFrame(JSON.stringify({ type: "SYSTEM", headers: { messageId: "m-ping", topic: "ping" }, data: { opaque: "p1" } }));
    expect(sentFrames[0]).toMatchObject({ code: 200, headers: { messageId: "m-ping" } });

    // 2. Tech message routed to tech host
    await stream.handleFrame(
      JSON.stringify({
        type: "CALLBACK",
        headers: { messageId: "m-tech", topic: "/v1.0/im/bot/messages/get" },
        data: JSON.stringify({
          senderCorpId: "corp-acme",
          msgId: "dm-tech-1",
          conversationId: "cid-tech-group",
          senderNick: "张工",
          senderStaffId: "s-tech",
          msgtype: "text",
          text: { content: "order-api 报错排查" },
        }),
      }),
    );
    expect(hosts.tech.tasks.size).toBe(1);
    expect(hosts.finance.tasks.size).toBe(0);

    // 3. Finance message routed to finance host
    await stream.handleFrame(
      JSON.stringify({
        type: "CALLBACK",
        headers: { messageId: "m-fin", topic: "/v1.0/im/bot/messages/get" },
        data: JSON.stringify({
          senderCorpId: "corp-acme",
          msgId: "dm-fin-1",
          conversationId: "cid-fin-group",
          senderNick: "王会计",
          senderStaffId: "s-fin",
          msgtype: "text",
          text: { content: "对账 PO-2026-0417" },
        }),
      }),
    );
    expect(hosts.finance.tasks.size).toBe(1);

    // 4. Push internal approval -> Stream card transport delivers with callbackType STREAM + HITL fields
    hosts.tech.tasks.set("sre-1", { template: "sre-guard", events: [] });
    const pushRes = await runtime.app.request("/internal/approvals", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKENS.internal}`, "content-type": "application/json" },
      body: JSON.stringify({
        domain: "tech",
        taskId: "sre-1",
        outbox: {
          id: "ob-stream-1",
          callId: "c1",
          tool: "git_merge_pr",
          args: { pr_number: 7, candidateSha: "sha-123", changedFiles: ["src/a.ts"], checksSummary: "all green", rollbackHint: "git revert sha-123" },
          summary: "合并 PR #7",
        },
      }),
    });
    expect(pushRes.status).toBe(200);
    expect(await pushRes.json()).toMatchObject({ ok: true, cardRef: "stream-ob-stream-1" });
    expect(delivered[0].card.callbackType).toBe("STREAM");
    expect(delivered[0].card.cardData.cardParamMap.artifactHash).toBe("sha-123");

    // 5. Card callback via Stream updates card
    await stream.handleFrame(
      JSON.stringify({
        type: "CALLBACK",
        headers: { messageId: "m-cb", topic: "/v1.0/card/instances/callback" },
        data: JSON.stringify({
          corpId: "corp-acme",
          outTrackId: "ob-stream-1",
          userId: "tech-lead",
          callbackId: "cb-stream-1",
          content: JSON.stringify({ cardPrivateData: { params: { action: "approve" } } }),
        }),
      }),
    );
    expect(updated).toHaveLength(1);
    expect(updated[0].cardData.cardParamMap.status).toBe("APPROVED");
    stream.stop();
  });

  it("enforces corpId anchor and per-domain approver RBAC (T19)", async () => {
    const { runtime, hosts } = setupRuntime({
      dingtalkCorpId: "corp-acme",
      approvers: { tech: ["tech-lead"], finance: ["fin-cfo"] },
    });

    hosts.finance.tasks.set("ap-1", { template: "ap-reconciler", events: [] });

    const wrongCorp = await runtime.handleDingTalkStreamMessage({
      senderCorpId: "corp-evil",
      msgId: "m1",
      conversationId: "cid",
      msgtype: "text",
      text: { content: "hi" },
    });
    expect(wrongCorp.status).toBe(403);
    expect(wrongCorp.body.error).toBe("CORP_ID_MISMATCH");

    await runtime.app.request("/internal/approvals", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKENS.internal}`, "content-type": "application/json" },
      body: JSON.stringify({
        domain: "finance",
        taskId: "ap-1",
        outbox: { id: "ob-fin", callId: "c1", tool: "dingtalk_send_message", args: { to: "v", text: "hi" }, summary: "发消息" },
      }),
    });

    const forbidden = await runtime.handleDingTalkStreamCard({
      corpId: "corp-acme",
      outTrackId: "ob-fin",
      userId: "tech-lead",
      callbackId: "cb-bad",
      content: JSON.stringify({ cardPrivateData: { params: { action: "approve" } } }),
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toBe("APPROVER_FORBIDDEN");

    const allowed = await runtime.handleDingTalkStreamCard({
      corpId: "corp-acme",
      outTrackId: "ob-fin",
      userId: "fin-cfo",
      callbackId: "cb-ok",
      content: JSON.stringify({ cardPrivateData: { params: { action: "approve" } } }),
    });
    expect(allowed.status).toBe(200);
    expect(allowed.body.decision).toBe("APPROVED");
  });

  it("createLiveDingTalkCardTransport caches token and delivers STREAM cards", async () => {
    const calls: string[] = [];
    const tr = createLiveDingTalkCardTransport({
      clientId: "cid",
      clientSecret: "csec",
      apiBase: "https://dingtalk.internal",
      fetch: (async (url: any, init: any) => {
        calls.push(`${init.method} ${url}`);
        if (String(url).endsWith("/oauth2/accessToken")) {
          return json({ accessToken: "tk-live", expireIn: 7200 });
        }
        return json({ success: true });
      }) as typeof fetch,
    });
    const r = await tr.deliverCard({ cardTemplateId: "tpl", outTrackId: "ob-1", cardData: { cardParamMap: {} } }, "fin-cfo");
    expect(r.cardRef).toBe("ob-1");
    await tr.updateCard({ outTrackId: "ob-1", cardData: { cardParamMap: { status: "APPROVED" } } });
    expect(calls).toEqual([
      "POST https://dingtalk.internal/v1.0/oauth2/accessToken",
      "POST https://dingtalk.internal/v1.0/card/instances/createAndDeliver",
      "PUT https://dingtalk.internal/v1.0/card/instances",
    ]);
  });

  it("GET /api/tasks/:domain/:taskId/evidence exports compliance bundle", async () => {
    const { runtime, hosts } = setupRuntime();
    hosts.finance.tasks.set("ap-1", { template: "ap-reconciler", events: [] });
    await runtime.app.request("/internal/approvals", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKENS.internal}`, "content-type": "application/json" },
      body: JSON.stringify({
        domain: "finance",
        taskId: "ap-1",
        outbox: { id: "ob-ev", callId: "c1", tool: "dingtalk_send_message", args: {}, summary: "对账" },
      }),
    });
    const r = await runtime.app.request("/api/tasks/finance/ap-1/evidence", {
      headers: { authorization: `Bearer ${TOKENS.console}` },
    });
    expect(r.status).toBe(200);
    const ev = await r.json();
    expect(ev.taskId).toBe("ap-1");
    expect(ev.approvals).toHaveLength(1);
    expect(ev.worldEffects).toHaveLength(1);
  });

  it("a redelivered Stream message (new frame messageId, same msgId) creates one task (M2)", async () => {
    const { runtime, hosts } = setupRuntime();
    const payload = { msgId: "dm-dup", conversationId: "cid-fin", msgtype: "text", text: { content: "对账 PO-1" } };
    const r1 = await runtime.handleDingTalkStreamMessage(payload, "frame-1");
    const r2 = await runtime.handleDingTalkStreamMessage(payload, "frame-2");
    expect(r1.status).toBe(200);
    expect(r2.body.duplicate).toBe(true);
    expect(hosts.finance.tasks.size).toBe(1);
  });

  it("frames are ACKed once stored; a slow or failing host never loses or duplicates the message (R2-B4)", async () => {
    const { runtime, hosts, db } = setupRuntime();
    let t = 1_000;
    const inbox = createInboxWorker({
      db,
      clock: () => t,
      log: () => {},
      baseDelayMs: 10,
      handle: (kind, payload, frameId) =>
        kind === "dingtalk.bot" ? runtime.handleDingTalkStreamMessage(payload, frameId) : runtime.handleDingTalkStreamCard(payload, frameId),
    });
    const acks: any[] = [];
    const stream = new DingTalkStreamClient({
      clientId: "app",
      clientSecret: "s",
      fetch: (async () => json({ endpoint: "wss://x", ticket: "t" })) as typeof fetch,
      createWebSocket: () => ({ onmessage: null, onclose: null, onerror: null, send: (d) => acks.push(JSON.parse(d)), close: () => {} }),
      onBotMessage: (p, h) => inbox.accept("dingtalk.bot", p, h.messageId),
      onCardCallback: (p, h) => inbox.accept("dingtalk.card", p, h.messageId),
      reconnectDelayMs: 0,
    });
    await stream.start();
    const frame = (id: string) =>
      JSON.stringify({
        type: "CALLBACK",
        headers: { messageId: id, topic: "/v1.0/im/bot/messages/get" },
        data: JSON.stringify({ msgId: "dm-slow", conversationId: "cid-fin", msgtype: "text", text: { content: "对账 PO-1" } }),
      });
    hosts.finance.mode = "throw"; // host down while the first frame and its redelivery arrive
    await stream.handleFrame(frame("f-1"));
    await stream.handleFrame(frame("f-2"));
    expect(acks.map((a) => a.code)).toEqual([200, 200]);
    expect(db.listInbox()).toHaveLength(1);
    await inbox.drain();
    expect(db.listInbox()[0]).toMatchObject({ status: "PENDING", attempts: 1 });
    hosts.finance.mode = "ok";
    t += 1_000;
    await inbox.drain();
    expect(db.listInbox()[0]).toMatchObject({ status: "DONE", lastStatus: 200 });
    expect(hosts.finance.tasks.size).toBe(1);
    stream.stop();
  });

  it("a frame that cannot be stored gets a non-200 ACK so DingTalk redelivers", async () => {
    const { db } = setupRuntime();
    const inbox = createInboxWorker({ db, handle: async () => ({ status: 200, body: {} }) });
    db.close();
    const acks: any[] = [];
    const stream = new DingTalkStreamClient({
      clientId: "app", clientSecret: "s", reconnectDelayMs: 0, log: () => {},
      fetch: (async () => json({ endpoint: "wss://x", ticket: "t" })) as typeof fetch,
      createWebSocket: () => ({ onmessage: null, onclose: null, onerror: null, send: (d) => acks.push(JSON.parse(d)), close: () => {} }),
      onBotMessage: (p, h) => inbox.accept("dingtalk.bot", p, h.messageId),
      onCardCallback: () => ({}),
    });
    await stream.start();
    await stream.handleFrame(JSON.stringify({ type: "CALLBACK", headers: { messageId: "f", topic: "/v1.0/im/bot/messages/get" }, data: '{"msgId":"m"}' }));
    expect(acks[0].code).toBe(500);
  });
});

describe("inbox lanes, keys and dead letters (R3-B2)", () => {
  const deferred = () => {
    let resolve!: (v: { status: number; body: any }) => void;
    const promise = new Promise<{ status: number; body: any }>((r) => (resolve = r));
    return { promise, resolve };
  };

  it("a slow agent run in one group holds up neither card callbacks nor other groups; one group stays in order", async () => {
    const db = new GatewayDb(":memory:");
    const slow = deferred();
    const seen: string[] = [];
    const inbox = createInboxWorker({
      db, log: () => {},
      handle: async (kind, p) => {
        seen.push(kind === "dingtalk.bot" ? p.msgId : `card:${p.outTrackId}`);
        return p.msgId === "tech-1" ? slow.promise : { status: 200, body: {} };
      },
    });
    inbox.accept("dingtalk.bot", { msgId: "tech-1", conversationId: "cid-tech" }, null);
    inbox.accept("dingtalk.bot", { msgId: "tech-2", conversationId: "cid-tech" }, null);
    inbox.accept("dingtalk.card", { outTrackId: "ob-1", userId: "u1", callbackId: "cb-1" }, null);
    inbox.accept("dingtalk.bot", { msgId: "fin-1", conversationId: "cid-fin" }, null);
    const drained = inbox.drain();
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual(["tech-1", "card:ob-1", "fin-1"]); // tech-2 waits behind tech-1 in its own lane only
    expect(db.listInbox("DONE").map((i) => i.dedupeKey).sort()).toEqual(["dingtalk.bot:fin-1", "dingtalk.card:cb-1"]);
    slow.resolve({ status: 200, body: {} });
    await drained;
    expect(seen).toEqual(["tech-1", "card:ob-1", "fin-1", "tech-2"]);
    expect(db.listInbox("PENDING")).toHaveLength(0);
  });

  it("a host that never answers times out into a retryable 502 instead of hanging the lane", async () => {
    const hang = ((_u: any, init: RequestInit = {}) =>
      new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    const { runtime } = setupRuntime({ fetch: hang, hostEventTimeoutMs: 50 });
    const started = Date.now();
    const r = await runtime.handleDingTalkStreamMessage({ msgId: "m-hang", conversationId: "cid", msgtype: "text", text: { content: "对账 PO-1" } }, "f");
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("card keys without callbackId accept staffId, out_track_id and object content", async () => {
    const db = new GatewayDb(":memory:");
    const inbox = createInboxWorker({ db, handle: async () => ({ status: 200, body: {} }) });
    const approve = { cardPrivateData: { params: { action: "approve" } } };
    const a = inbox.accept("dingtalk.card", { out_track_id: "ob-1", staffId: "s1", content: approve }, "frame-1");
    const redelivered = inbox.accept("dingtalk.card", { out_track_id: "ob-1", staffId: "s1", content: { ...approve } }, "frame-2");
    const reject = inbox.accept("dingtalk.card", { out_track_id: "ob-1", staffId: "s1", content: { cardPrivateData: { params: { action: "reject" } } } }, "frame-3");
    expect([a.duplicate, redelivered.duplicate, reject.duplicate]).toEqual([false, true, false]);
    expect(db.listInbox().map((i) => i.dedupeKey).join("\n")).not.toMatch(/frame-|object Object/);
  });

  it("gives up after maxAttempts into DEAD; REQUEST_IN_PROGRESS retries use a short backoff cap", async () => {
    const db = new GatewayDb(":memory:");
    let t = 0;
    let answer = { status: 502, body: { error: "HOST_ERROR" } } as { status: number; body: any };
    const inbox = createInboxWorker({ db, clock: () => t, log: () => {}, baseDelayMs: 1_000, maxDelayMs: 600_000, inProgressMaxDelayMs: 5_000, maxAttempts: 4, handle: async () => answer });
    inbox.accept("dingtalk.bot", { msgId: "m", conversationId: "c" }, null);
    for (let i = 0; i < 3; i++) {
      await inbox.drain();
      t = db.listInbox()[0]!.nextAt;
    }
    answer = { status: 409, body: { error: "REQUEST_IN_PROGRESS" } };
    expect(db.listInbox()[0]).toMatchObject({ status: "PENDING", attempts: 3 });
    await inbox.drain();
    expect(db.listInbox()[0]).toMatchObject({ status: "DEAD", attempts: 4, lastStatus: 409 });

    const busy = createInboxWorker({ db, clock: () => t, log: () => {}, baseDelayMs: 1_000, maxDelayMs: 600_000, inProgressMaxDelayMs: 5_000, handle: async () => answer });
    busy.accept("dingtalk.bot", { msgId: "m2", conversationId: "c" }, null);
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      await busy.drain();
      const next = db.listInbox("PENDING")[0]!.nextAt;
      delays.push(next - t);
      t = next;
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
  });

  it("a backlog in one busy group does not hide a card callback queued behind it (R4-M2)", async () => {
    const db = new GatewayDb(":memory:");
    let release!: () => void;
    const slow = new Promise<{ status: number; body: any }>((r) => (release = () => r({ status: 200, body: {} })));
    const seen: string[] = [];
    const inbox = createInboxWorker({ db, log: () => {}, handle: async (kind, p) => (seen.push(kind === "dingtalk.bot" ? p.msgId : "card"), kind === "dingtalk.bot" ? slow : { status: 200, body: {} }) });
    for (let i = 0; i < 450; i++) inbox.accept("dingtalk.bot", { msgId: `m${i}`, conversationId: "busy" }, null);
    inbox.accept("dingtalk.card", { outTrackId: "ob-1", userId: "u", callbackId: "cb" }, null);
    const drained = inbox.drain();
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual(["m0", "card"]);
    release();
    await drained;
  });

  it("an old inbox table without DEAD is migrated, and a DEAD item can be replayed (R4-M2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-mig-"));
    const file = join(dir, "g.sqlite");
    const old = new Database(file);
    old.exec(`CREATE TABLE inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
      frame_id TEXT, status TEXT NOT NULL CHECK (status IN ('PENDING','DONE')), attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
      last_status INTEGER, last_error TEXT, created_at INTEGER NOT NULL, done_at INTEGER)`);
    old.prepare("INSERT INTO inbox(kind,dedupe_key,payload,status,next_at,created_at) VALUES ('dingtalk.bot','k','{\"msgId\":\"k\"}','PENDING',0,0)").run();
    old.close();
    const db = new GatewayDb(file);
    const inbox = createInboxWorker({ db, log: () => {}, maxAttempts: 1, handle: async () => ({ status: 502, body: {} }) });
    await inbox.drain();
    const [item] = db.listInbox();
    expect(item).toMatchObject({ status: "DEAD", dedupeKey: "k" });
    expect(db.retryInboxNow(item!.id, 5)).toBe(true);
    expect(db.listInbox()[0]).toMatchObject({ status: "PENDING", attempts: 0, nextAt: 5 });
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
});

describe("decision retries across approval expiry (R5-B1, R6-M2, R6-M3, R6-S2)", () => {
  it.each([
    ["reject", { ok: true, outboxId: "ob-receipt", decisionStatus: "APPROVED", status: "RUNNING" }, "DECISION_MISMATCH"],
    ["approve", { ok: true, outboxId: "ob-receipt", decisionStatus: "REJECTED", status: "SLEEPING" }, "DECISION_MISMATCH"],
    ["approve", { ok: true, outboxId: "ob-other", decisionStatus: "APPROVED", status: "RUNNING" }, "OUTBOX_MISMATCH"],
  ])("refuses to persist when untrusted host contradicts %s with %j (R6-M2)", async (action, hostBody, expectedError) => {
    const updatedCards: any[] = [];
    const { runtime, db } = setupRuntime({
      approvers: { finance: ["lead"] },
      log: () => {},
      cardTransport: { deliverCard: async () => ({ cardRef: "c" }), updateCard: async (card) => { updatedCards.push(card); } },
      fetch: (async () => json(hostBody)) as typeof fetch,
    });
    try {
      db.insertApproval({ outboxId: "ob-receipt", domain: "finance", taskId: "ap-1", tool: "send_vendor_email", args: {}, summary: "", card: {}, createdAt: 1 });
      const result = await runtime.handleDingTalkStreamCard({ outTrackId: "ob-receipt", userId: "lead", callbackId: `cb-${action}-${expectedError}`, content: { params: { action } } }, "f1");
      expect(result).toMatchObject({ status: 502, body: { ok: false, error: expectedError } });
      expect(db.getApproval("ob-receipt")!.status).toBe("PENDING");
      expect(updatedCards).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it.each(["REJECTED", "APPROVED"] as const)("never signs a new ApprovalProof for an already %s approval within its expiry window (R6-M3)", async (priorStatus) => {
    const sent: any[] = [];
    const { runtime, db } = setupRuntime({
      approvers: { finance: ["lead"] },
      clock: () => 1500,
      fetch: (async (_u, init) => {
        sent.push(JSON.parse(String(init?.body)));
        return json({ ok: false, error: `OUTBOX_ALREADY_${priorStatus}` });
      }) as typeof fetch,
    });
    try {
      db.insertApproval({ outboxId: "ob-done", domain: "finance", taskId: "ap-1", tool: "send_vendor_email", args: {}, summary: "", card: {}, createdAt: 1000, expiresAt: 5000 });
      db.decideApproval("ob-done", { status: priorStatus, by: "lead", note: null, at: 1200, card: {} });
      const result = await runtime.handleDingTalkStreamCard({ outTrackId: "ob-done", userId: "lead", callbackId: `fresh-${priorStatus}`, content: { params: { action: "approve" } } }, "f1");
      expect(result).toMatchObject({ status: 409, body: { ok: false, error: `OUTBOX_ALREADY_${priorStatus}` } });
      expect(sent).toHaveLength(1);
      expect(sent[0].payload).not.toHaveProperty("proof");
      expect(db.getApproval("ob-done")!.status).toBe(priorStatus);
    } finally {
      db.close();
    }
  });

  it.each(["lost-request", "lost-response", "slow-host", "reject-flip"])("%s: expiry never grants new execution authority", async (scenario) => {
    const dir = mkdtempSync(join(tmpdir(), "gw-expiry-"));
    let time = 1000;
    let hostTime = time;
    const kernel = Kernel.create(dir, { taskId: "ap-1", domain: "finance", template: "test" }, {
      registry: ToolRegistry.create([]), model: { next: async () => ({ finish: "sleep" }) },
      requireProof: true, clock: () => hostTime,
    });
    const intentSeq = kernel.store.append("tool_intent", { tool: "send_vendor_email", args: {} }, "c1");
    kernel.store.insertEffect({ callId: "c1", tool: "send_vendor_email", args: {}, risk: "write", replay: "unsafe", state: "PENDING_APPROVAL", attempts: 0, idempotencyKey: "k1", intentSeq });
    kernel.store.insertOutbox({ id: "ob-x", callId: "c1", summary: "", expiresAt: 2000 });
    const sent: any[] = [];
    const { runtime, db } = setupRuntime({
      approvers: { finance: ["lead"] }, clock: () => time,
      fetch: (async (_url, init) => {
        const event = JSON.parse(String(init?.body));
        sent.push(event);
        if (sent.length === 1) {
          if (scenario === "lost-response" || scenario === "reject-flip") kernel.deliver(event);
          throw new Error("connection lost");
        }
        const receipt = kernel.deliver(event);
        return json({ ...receipt, decisionStatus: receipt.status, status: kernel.store.getTask().status });
      }) as typeof fetch,
    });
    try {
      db.insertApproval({ outboxId: "ob-x", domain: "finance", taskId: "ap-1", tool: "send_vendor_email", args: {}, summary: "", card: {}, createdAt: 1000, expiresAt: 2000, machine: null });
      const card = (action: string) => ({ outTrackId: "ob-x", userId: "lead", callbackId: "cb-x", content: JSON.stringify({ cardPrivateData: { params: { action } } }) });
      const action = scenario === "reject-flip" ? "reject" : "approve";
      expect((await runtime.handleDingTalkStreamCard(card(action), "f1")).status).toBe(502);
      if (action === "approve") expect(sent[0].payload.proof).toEqual(expect.any(String));
      time = 3000;
      hostTime = scenario === "slow-host" ? 1500 : time;
      if (scenario === "reject-flip") {
        const flipped = await runtime.handleDingTalkStreamCard(card("approve"), "f2");
        expect(flipped).toMatchObject({ status: 409, body: { error: "DECISION_MISMATCH" } });
        expect(sent).toHaveLength(1);
      }
      const result = await runtime.handleDingTalkStreamCard(card(action), "f3");
      expect(sent[1].payload).not.toHaveProperty("proof");
      if (scenario === "lost-request") {
        expect(result).toMatchObject({ status: 410, body: { error: "OUTBOX_EXPIRED" } });
        expect(db.getApproval("ob-x")!.status).toBe("EXPIRED");
        expect(kernel.store.getOutbox("ob-x")!.status).toBe("EXPIRED");
      } else if (scenario === "slow-host") {
        expect(result).toMatchObject({ status: 409, body: { error: "MISSING_APPROVAL_PROOF" } });
        expect(db.getApproval("ob-x")!.status).toBe("EXPIRED");
        expect(kernel.store.getOutbox("ob-x")!.status).toBe("PENDING");
      } else {
        const status = action === "approve" ? "APPROVED" : "REJECTED";
        expect(result).toMatchObject({ status: 200, body: { duplicate: true, decision: status } });
        expect(db.getApproval("ob-x")!.status).toBe(status);
        expect(kernel.store.getOutbox("ob-x")!.status).toBe(status);
      }
      expect((await runtime.handleDingTalkStreamCard({ ...card("approve"), callbackId: "fresh" }, "f4")).status).toBe(410);
    } finally {
      db.close();
      kernel.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
