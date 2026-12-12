import { verifyApprovalProof } from "@ll/durable-kernel";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEMO_FINANCE_TEXT,
  deriveTaskId,
  signDingTalkPayload,
  signSentryPayload,
  signWeComPayload,
} from "../src/index.js";
import { setup, TOKENS, URLS } from "./fakes.js";

const hash10 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 10);
const SENTRY = { event_id: "evt-1", title: "TypeError: Cannot read properties of undefined (reading 'discount')", service: "order-api", level: "error", culprit: "applyCoupon", message: "boom" };
const DING = (msgId = "msg-1", content = "闲鱼回收订单 PO-2026-0417，实付 1600 元，比采购单 1280 多出 320 元，请核对") =>
  ({ msgId, conversationId: "cid-1", senderNick: "王会计", senderStaffId: "s-1", msgtype: "text", text: { content } });
const dingCard = (outboxId: string, params: Record<string, unknown>, callbackId = "cb-1") =>
  ({ outTrackId: outboxId, userId: "manager-1", callbackId, content: JSON.stringify({ cardPrivateData: { params } }) });

describe("task id derivation", () => {
  it("sre-/ap- + first 10 hex of sha256(requestId)", () => {
    expect(deriveTaskId("sre", "abc")).toBe(`sre-${hash10("abc")}`);
    expect(deriveTaskId("ap", "abc")).toMatch(/^ap-[0-9a-f]{10}$/);
  });
});

describe("idempotency", () => {
  it("duplicate requestId replays the stored response (same status, duplicate:true) without re-calling the host", async () => {
    const { post, hostEvents } = setup();
    const r1 = await post("/webhooks/sentry", SENTRY);
    expect(r1.status).toBe(200);
    const b1 = await r1.json();
    expect(b1).toMatchObject({ ok: true, duplicate: false, requestId: "evt-1", taskId: `sre-${hash10("evt-1")}`, domain: "tech" });
    const r2 = await post("/webhooks/sentry", SENTRY);
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ...b1, duplicate: true });
    expect(hostEvents()).toHaveLength(1);
  });

  it("x-request-id header beats body requestId beats native id", async () => {
    const { post, hostEvents } = setup();
    await post("/webhooks/sentry", { ...SENTRY, requestId: "body-id" }, { "x-request-id": "hdr-id" });
    await post("/webhooks/sentry", { ...SENTRY, requestId: "body-id" });
    expect(hostEvents().map((c) => c.body.requestId)).toEqual(["hdr-id", "body-id"]);
    expect(hostEvents()[0]!.path).toBe(`/tasks/sre-${hash10("hdr-id")}/events`);
  });

  it("missing requestId -> 400 and the host is not called", async () => {
    const { post, hostEvents } = setup();
    const { event_id: _, ...noId } = SENTRY;
    const r = await post("/webhooks/sentry", noId);
    expect(r.status).toBe(400);
    expect((await r.json()).error).toBe("MISSING_REQUEST_ID");
    const { msgId: __, ...noMsgId } = DING();
    expect((await post("/im/dingtalk/message", noMsgId)).status).toBe(400);
    expect((await post("/im/wecom/card-callback", { EventKey: "approve:ob-1", FromUserName: "x" })).status).toBe(400);
    expect(hostEvents()).toHaveLength(0);
  });

  it("host 5xx or network failure releases the claim so a retry goes through", async () => {
    const { post, hosts, hostEvents } = setup();
    hosts.tech.mode = "500";
    const r1 = await post("/webhooks/sentry", SENTRY);
    expect(r1.status).toBe(502);
    expect((await r1.json()).error).toBe("HOST_ERROR");
    hosts.tech.mode = "throw";
    const r2 = await post("/webhooks/sentry", SENTRY);
    expect(r2.status).toBe(502);
    expect((await r2.json()).error).toBe("HOST_UNREACHABLE");
    hosts.tech.mode = "ok";
    const r3 = await post("/webhooks/sentry", SENTRY);
    expect(r3.status).toBe(200);
    expect((await r3.json()).duplicate).toBe(false);
    expect(hostEvents()).toHaveLength(3);
    expect((await (await post("/webhooks/sentry", SENTRY)).json()).duplicate).toBe(true);
    expect(hostEvents()).toHaveLength(3);
  });

  it("concurrent in-progress duplicate -> 409", async () => {
    const { post, hosts, hostEvents } = setup();
    let release!: () => void;
    hosts.tech.gate = new Promise<void>((r) => (release = r));
    const first = post("/webhooks/sentry", SENTRY);
    await new Promise((r) => setTimeout(r, 10));
    const second = await post("/webhooks/sentry", SENTRY);
    expect(second.status).toBe(409);
    expect((await second.json()).error).toBe("REQUEST_IN_PROGRESS");
    release();
    expect((await first).status).toBe(200);
    expect(hostEvents()).toHaveLength(1);
  });

  it("stale in-progress claim (crashed attempt) is taken over", async () => {
    const { db, post, hostEvents } = setup({ inflightTimeoutMs: 5 });
    db.claim("evt-1", "webhooks/sentry", 0, 5); // simulate crashed earlier attempt
    expect((await post("/webhooks/sentry", SENTRY)).status).toBe(200);
    expect(hostEvents()).toHaveLength(1);
  });

  it("same requestId on a different route -> 422", async () => {
    const { post } = setup();
    await post("/webhooks/sentry", SENTRY, { "x-request-id": "shared" });
    const r = await post("/im/dingtalk/message", DING(), { "x-request-id": "shared" });
    expect(r.status).toBe(422);
  });
});

describe("routing", () => {
  it("sentry -> tech host with create {sre-guard, title} and webhook.sentry payload", async () => {
    const { post, hostEvents, db } = setup();
    await post("/webhooks/sentry", SENTRY);
    const [c] = hostEvents();
    expect(c!.url).toBe(`${URLS.tech}/tasks/sre-${hash10("evt-1")}/events`);
    expect(c!.headers.authorization).toBe(`Bearer ${TOKENS.internal}`);
    expect(c!.body).toEqual({ requestId: "evt-1", source: "webhook", type: "webhook.sentry", payload: SENTRY, create: { template: "sre-guard", title: SENTRY.title } });
    expect(db.getTask(`sre-${hash10("evt-1")}`)).toMatchObject({ domain: "tech", template: "sre-guard", title: SENTRY.title });
  });

  it("DingTalk message -> finance host, ap-<hash>, title = first 30 chars", async () => {
    const { post, hostEvents } = setup();
    const r = await post("/im/dingtalk/message", DING());
    expect(r.status).toBe(200);
    const [c] = hostEvents("finance");
    const text = DING().text.content;
    expect(c!.url).toBe(`${URLS.finance}/tasks/ap-${hash10("msg-1")}/events`);
    expect(c!.body).toEqual({
      requestId: "msg-1", source: "dingtalk", type: "im.message",
      payload: { sender: "王会计", text, conversationId: "cid-1", msgId: "msg-1" },
      create: { template: "ap-reconciler", title: Array.from(text).slice(0, 30).join("") },
    });
    expect(c!.body.create.title).toHaveLength(30);
    expect(hostEvents("tech")).toHaveLength(0);
  });

  it("WeCom message -> finance host", async () => {
    const { post, hostEvents } = setup();
    await post("/im/wecom/message", { MsgId: "w-1", FromUserName: "zhangsan", Content: "短消息", MsgType: "text" });
    const [c] = hostEvents("finance");
    expect(c!.path).toBe(`/tasks/ap-${hash10("w-1")}/events`);
    expect(c!.body).toMatchObject({ source: "wecom", type: "im.message", payload: { sender: "zhangsan", text: "短消息", conversationId: "zhangsan", msgId: "w-1" }, create: { template: "ap-reconciler", title: "短消息" } });
  });

  it("non-text IM messages are acknowledged and ignored; bad JSON -> 400", async () => {
    const { post, app, clock, hostEvents } = setup();
    const r = await post("/im/dingtalk/message", { msgId: "p", msgtype: "picture" });
    expect(r.status).toBe(200);
    expect((await r.json()).ignored).toBe(true);
    const bad = await app.request("/webhooks/sentry", {
      method: "POST",
      headers: signSentryPayload(TOKENS.sentryWebhook, "{nope", Math.floor(clock.now() / 1000)),
      body: "{nope",
    });
    expect(bad.status).toBe(400);
    expect(hostEvents()).toHaveLength(0);
  });
});

describe("external webhook & IM signature verification (U1)", () => {
  it("fail-closed 401 when external webhook secrets are unconfigured", async () => {
    const { app, clock, hostEvents } = setup({ externalSecrets: {} });
    const rawSentry = JSON.stringify(SENTRY);
    const r1 = await app.request("/webhooks/sentry", {
      method: "POST",
      headers: { "content-type": "application/json", ...signSentryPayload("any", rawSentry, Math.floor(clock.now() / 1000)) },
      body: rawSentry,
    });
    expect(r1.status).toBe(401);
    expect((await r1.json()).error).toBe("WEBHOOK_SECRET_NOT_CONFIGURED");
    const r2 = await app.request("/im/dingtalk/message", { method: "POST", body: JSON.stringify(DING()) });
    expect(r2.status).toBe(401);
    const r3 = await app.request("/im/wecom/card-callback", { method: "POST", body: "{}" });
    expect(r3.status).toBe(401);
    expect(hostEvents()).toHaveLength(0);
  });

  it("Sentry raw-body HMAC: rejects missing, wrong, tampered-byte, and expired timestamps; accepts valid", async () => {
    const { app, clock, hostEvents } = setup({ signatureMaxSkewMs: 60_000 });
    const raw = JSON.stringify(SENTRY);
    const tsSec = Math.floor(clock.now() / 1000);
    expect((await app.request("/webhooks/sentry", { method: "POST", body: raw })).status).toBe(401);
    expect((await app.request("/webhooks/sentry", { method: "POST", headers: { "sentry-hook-signature": "00".repeat(32) }, body: raw })).status).toBe(401);
    // Tamper 1 byte in whitespace after signing
    const sigHeaders = signSentryPayload(TOKENS.sentryWebhook, raw, tsSec);
    expect((await app.request("/webhooks/sentry", { method: "POST", headers: sigHeaders, body: raw + " " })).status).toBe(401);
    // Expired timestamp
    const oldHeaders = signSentryPayload(TOKENS.sentryWebhook, raw, tsSec - 120);
    expect((await app.request("/webhooks/sentry", { method: "POST", headers: oldHeaders, body: raw })).status).toBe(401);
    expect(hostEvents()).toHaveLength(0);
    // Valid
    expect((await app.request("/webhooks/sentry", { method: "POST", headers: sigHeaders, body: raw })).status).toBe(200);
    expect(hostEvents()).toHaveLength(1);
  });

  it("DingTalk message & card-callback HMAC: rejects missing, wrong, tampered, expired; accepts valid", async () => {
    const { app, clock, pushApproval, hostEvents } = setup({ signatureMaxSkewMs: 60_000 });
    await pushApproval();
    const rawMsg = JSON.stringify(DING());
    const ts = clock.now();
    const msgHdrs = signDingTalkPayload(TOKENS.dingtalkCallback, rawMsg, ts);
    expect((await app.request("/im/dingtalk/message", { method: "POST", body: rawMsg })).status).toBe(401);
    expect((await app.request("/im/dingtalk/message", { method: "POST", headers: { ...msgHdrs, "x-dingtalk-signature": "bad==" }, body: rawMsg })).status).toBe(401);
    expect((await app.request("/im/dingtalk/message", { method: "POST", headers: msgHdrs, body: rawMsg.replace("msg-1", "msg-2") })).status).toBe(401);
    expect((await app.request("/im/dingtalk/message", { method: "POST", headers: signDingTalkPayload(TOKENS.dingtalkCallback, rawMsg, ts - 120_000), body: rawMsg })).status).toBe(401);
    expect((await app.request("/im/dingtalk/message", { method: "POST", headers: msgHdrs, body: rawMsg })).status).toBe(200);

    const rawCard = JSON.stringify(dingCard("ob-1", { action: "approve" }));
    const cardHdrs = signDingTalkPayload(TOKENS.dingtalkCallback, rawCard, clock.now());
    expect((await app.request("/im/dingtalk/card-callback", { method: "POST", body: rawCard })).status).toBe(401);
    expect((await app.request("/im/dingtalk/card-callback", { method: "POST", headers: cardHdrs, body: rawCard })).status).toBe(200);
    expect(hostEvents("finance")).toHaveLength(2);
  });

  it("WeCom message & card-callback HMAC: rejects missing, wrong, tampered, expired; accepts valid", async () => {
    const { app, clock, pushApproval, hostEvents } = setup({ signatureMaxSkewMs: 60_000 });
    await pushApproval();
    const rawMsg = JSON.stringify({ MsgId: "w-1", FromUserName: "zhangsan", Content: "对账", MsgType: "text" });
    const tsSec = Math.floor(clock.now() / 1000);
    const msgHdrs = signWeComPayload(TOKENS.wecomCallback, rawMsg, tsSec, "n1");
    expect((await app.request("/im/wecom/message", { method: "POST", body: rawMsg })).status).toBe(401);
    expect((await app.request("/im/wecom/message", { method: "POST", headers: { ...msgHdrs, "x-wecom-signature": "ff".repeat(32) }, body: rawMsg })).status).toBe(401);
    expect((await app.request("/im/wecom/message", { method: "POST", headers: msgHdrs, body: " " + rawMsg })).status).toBe(401);
    expect((await app.request("/im/wecom/message", { method: "POST", headers: signWeComPayload(TOKENS.wecomCallback, rawMsg, tsSec - 120, "n2"), body: rawMsg })).status).toBe(401);
    expect((await app.request("/im/wecom/message", { method: "POST", headers: msgHdrs, body: rawMsg })).status).toBe(200);

    const rawCard = JSON.stringify({ EventKey: "approve:ob-1", FromUserName: "lisi", TaskId: "wt-9" });
    const cardHdrs = signWeComPayload(TOKENS.wecomCallback, rawCard, Math.floor(clock.now() / 1000), "n3");
    expect((await app.request("/im/wecom/card-callback", { method: "POST", body: rawCard })).status).toBe(401);
    expect((await app.request("/im/wecom/card-callback", { method: "POST", headers: cardHdrs, body: rawCard })).status).toBe(200);
    expect(hostEvents("finance")).toHaveLength(2);
  });
});

describe("/internal/approvals", () => {
  it("requires the internal token", async () => {
    const { post } = setup();
    expect((await post("/internal/approvals", {})).status).toBe(401);
    expect((await post("/internal/approvals", {}, { authorization: "Bearer wrong" })).status).toBe(401);
  });
  it("stores a PENDING row, renders a DingTalk card into im_outbox, is idempotent on outbox id", async () => {
    const { pushApproval, db, api } = setup();
    const r1 = await pushApproval();
    expect(await r1.json()).toEqual({ ok: true, cardRef: "card-ob-1", duplicate: false });
    const r2 = await pushApproval();
    expect(await r2.json()).toEqual({ ok: true, cardRef: "card-ob-1", duplicate: true });
    const a = db.getApproval("ob-1")!;
    expect(a).toMatchObject({ domain: "finance", taskId: "ap-0123456789", tool: "send_vendor_email", status: "PENDING", summary: "向供应商发送差额核对邮件" });
    const ims = db.listIm();
    expect(ims).toHaveLength(1);
    expect(ims[0]).toMatchObject({ channel: "dingtalk", kind: "approval_card", toUser: "finance-approvers" });
    expect((ims[0]!.payload as any).outTrackId).toBe("ob-1");
    const list = await (await api("/api/approvals?status=PENDING")).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ outboxId: "ob-1", status: "PENDING", decidedBy: null, card: { outTrackId: "ob-1" } });
  });
  it("validates the body", async () => {
    const { internal } = setup();
    expect((await internal("/internal/approvals", { domain: "hr", taskId: "t", outbox: { id: "o", tool: "x" } })).status).toBe(400);
    expect((await internal("/internal/approvals", { domain: "tech", taskId: "t", outbox: {} })).status).toBe(400);
  });
});

describe("decision flow", () => {
  const ARGS = { to: "vendor@xianyu.example", subject: "PO-2026-0417 差额 320 元", amounts: [1600, 1280] };

  it("DingTalk approve mints a proof bound to exactly the stored tool/args", async () => {
    const { pushApproval, post, hostEvents, db } = setup();
    await pushApproval({ args: ARGS });
    const r = await post("/im/dingtalk/card-callback", dingCard("ob-1", { action: "approve" }));
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ ok: true, duplicate: false, requestId: "cb-1", outboxId: "ob-1", decision: "APPROVED", approval: { status: "APPROVED", decidedBy: "manager-1" } });
    const [c] = hostEvents("finance");
    expect(c!.path).toBe("/tasks/ap-0123456789/events");
    expect(c!.body).toMatchObject({ requestId: "cb-1", source: "dingtalk", type: "outbox.decision", payload: { outboxId: "ob-1", decision: "APPROVED", actor: "manager-1" } });
    expect(c!.body.create).toBeUndefined();
    const proof = c!.body.payload.proof;
    const base = { domain: "finance", taskId: "ap-0123456789", outboxId: "ob-1", tool: "send_vendor_email" };
    expect(verifyApprovalProof(TOKENS.secret, proof, { ...base, args: ARGS })).toBe(true);
    expect(verifyApprovalProof(TOKENS.secret, proof, { ...base, args: { ...ARGS, amounts: [1600, 1] } })).toBe(false);
    expect(verifyApprovalProof(TOKENS.secret, proof, { ...base, tool: "pay_vendor", args: ARGS })).toBe(false);
    expect(verifyApprovalProof("other-secret", proof, { ...base, args: ARGS })).toBe(false);
    // card updated + IM card_update pushed
    expect(db.getApproval("ob-1")!.card).toMatchObject({ cardData: { cardParamMap: { status: "APPROVED" } } });
    expect(db.listIm()[0]).toMatchObject({ kind: "card_update" });
  });

  it("DingTalk reject carries note and resume:false, no proof", async () => {
    const { pushApproval, post, hostEvents, db } = setup();
    await pushApproval();
    const r = await post("/im/dingtalk/card-callback", dingCard("ob-1", { action: "reject", note: "先电话确认差额", resume: false }));
    expect(r.status).toBe(200);
    const p = hostEvents()[0]!.body.payload;
    expect(p).toEqual({ outboxId: "ob-1", decision: "REJECTED", actor: "manager-1", note: "先电话确认差额", resume: false });
    expect("proof" in p).toBe(false);
    expect(db.getApproval("ob-1")).toMatchObject({ status: "REJECTED", decisionNote: "先电话确认差额", decidedBy: "manager-1" });
  });

  it("WeCom approve/reject via EventKey, requestId = TaskId", async () => {
    const { pushApproval, post, hostEvents } = setup();
    await pushApproval({ domain: "tech", taskId: "sre-aaaaaaaaaa", outboxId: "ob-t", tool: "open_pr", args: { title: "fix" } });
    await pushApproval({ outboxId: "ob-f" });
    const r1 = await post("/im/wecom/card-callback", { EventKey: "approve:ob-t", FromUserName: "lisi", TaskId: "wt-1" });
    expect(r1.status).toBe(200);
    const [c1] = hostEvents("tech");
    expect(c1!.body).toMatchObject({ requestId: "wt-1", source: "wecom", payload: { decision: "APPROVED", actor: "lisi" } });
    expect(verifyApprovalProof(TOKENS.secret, c1!.body.payload.proof, { domain: "tech", taskId: "sre-aaaaaaaaaa", outboxId: "ob-t", tool: "open_pr", args: { title: "fix" } })).toBe(true);
    await post("/im/wecom/card-callback", { EventKey: "reject:ob-f", FromUserName: "lisi", TaskId: "wt-2" });
    const [c2] = hostEvents("finance");
    expect(c2!.body.payload).toEqual({ outboxId: "ob-f", decision: "REJECTED", actor: "lisi" });
  });

  it("unknown outbox -> 404 and the host is not called", async () => {
    const { post, api, hostEvents } = setup();
    expect((await post("/im/dingtalk/card-callback", dingCard("nope", { action: "approve" }))).status).toBe(404);
    expect((await post("/im/wecom/card-callback", { EventKey: "approve:nope", TaskId: "x" })).status).toBe(404);
    expect((await api("/api/approvals/nope/decision", { action: "approve" })).status).toBe(404);
    expect(hostEvents()).toHaveLength(0);
  });

  it("same callback replayed -> duplicate:true; a second, different decision -> 409 passthrough, row untouched", async () => {
    const { pushApproval, post, api, hostEvents, db } = setup();
    await pushApproval();
    await post("/im/dingtalk/card-callback", dingCard("ob-1", { action: "approve" }, "cb-1"));
    const dup = await post("/im/dingtalk/card-callback", dingCard("ob-1", { action: "approve" }, "cb-1"));
    expect(dup.status).toBe(200);
    expect((await dup.json()).duplicate).toBe(true);
    expect(hostEvents()).toHaveLength(1);

    const second = await api("/api/approvals/ob-1/decision", { action: "reject", note: "late", requestId: "con-1" });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ ok: false, error: "OUTBOX_ALREADY_APPROVED", outboxId: "ob-1" });
    expect(hostEvents()).toHaveLength(2);
    expect(db.getApproval("ob-1")).toMatchObject({ status: "APPROVED", decidedBy: "manager-1", decisionNote: null });
    // the 409 is a final answer, replayed for the same requestId
    const again = await api("/api/approvals/ob-1/decision", { action: "reject", requestId: "con-1" });
    expect(again.status).toBe(409);
    expect((await again.json()).duplicate).toBe(true);
    expect(hostEvents()).toHaveLength(2);
  });

  it("console decision: note/resume passthrough, actor pinned to console, generated requestId", async () => {
    const { pushApproval, api, hostEvents } = setup();
    await pushApproval();
    const r = await api("/api/approvals/ob-1/decision", { action: "reject", note: "改为先发询价", resume: false, actor: "ops@console" });
    expect(r.status).toBe(200);
    const c = hostEvents()[0]!;
    expect(c.body.source).toBe("console");
    expect(c.body.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(c.body.payload).toEqual({ outboxId: "ob-1", decision: "REJECTED", actor: "console", note: "改为先发询价", resume: false });
    expect((await api("/api/approvals/ob-1/decision", { action: "maybe" })).status).toBe(400);
  });

  it("host failure during decision leaves the row PENDING and allows retry", async () => {
    const { pushApproval, post, hosts, db } = setup();
    await pushApproval();
    hosts.finance.mode = "throw";
    expect((await post("/im/dingtalk/card-callback", dingCard("ob-1", { action: "approve" }))).status).toBe(502);
    expect(db.getApproval("ob-1")!.status).toBe("PENDING");
    hosts.finance.mode = "ok";
    expect((await post("/im/dingtalk/card-callback", dingCard("ob-1", { action: "approve" }))).status).toBe(200);
    expect(db.getApproval("ob-1")!.status).toBe("APPROVED");
  });

  it("expired PENDING approval is marked EXPIRED (410) and mints no proof", async () => {
    const { pushApproval, api, clock, hostEvents, db } = setup({ approvalTtlMs: 5_000 });
    await pushApproval();
    clock.advance(6_000);
    const r = await api("/api/approvals/ob-1/decision", { action: "approve" });
    expect(r.status).toBe(410);
    expect(await r.json()).toMatchObject({ ok: false, error: "OUTBOX_EXPIRED", outboxId: "ob-1" });
    expect(db.getApproval("ob-1")!.status).toBe("EXPIRED");
    expect(hostEvents()).toHaveLength(0);
  });
});

describe("/internal/events", () => {
  const FIRED = { requestId: "timer:tm1", source: "timer", type: "timer.fired", domain: "finance", taskId: "ap-0123456789", payload: { timerId: "tm1", scheduledFor: 1, firedAt: 2, payload: { kind: "vendor-followup" } } };
  it("needs the internal token", async () => {
    const { post, api } = setup();
    expect((await post("/internal/events", FIRED)).status).toBe(401);
    expect((await api("/internal/events", FIRED)).status).toBe(401); // console token is not enough
  });
  it("forwards to the right host (no create) and dedupes", async () => {
    const { internal, hosts, hostEvents } = setup();
    hosts.finance.tasks.set("ap-0123456789", { template: "ap-reconciler", events: [] });
    const r = await internal("/internal/events", FIRED);
    expect(r.status).toBe(200);
    const [c] = hostEvents("finance");
    expect(c!.path).toBe("/tasks/ap-0123456789/events");
    expect(c!.body).toEqual({ requestId: "timer:tm1", source: "timer", type: "timer.fired", payload: FIRED.payload });
    expect((await (await internal("/internal/events", FIRED)).json()).duplicate).toBe(true);
    expect(hostEvents()).toHaveLength(1);
  });
  it("propagates host 404 (unknown task) and fails non-2xx on host down so the timer retries", async () => {
    const { internal, hosts } = setup();
    expect((await internal("/internal/events", FIRED)).status).toBe(404);
    hosts.finance.mode = "throw";
    expect((await internal("/internal/events", { ...FIRED, requestId: "timer:tm2" })).status).toBe(502);
    expect((await internal("/internal/events", { ...FIRED, requestId: undefined })).status).toBe(400);
    expect((await internal("/internal/events", { ...FIRED, domain: "hr" })).status).toBe(400);
  });
});

describe("/api auth + CORS", () => {
  it("401 without / with wrong console token", async () => {
    const { app } = setup();
    expect((await app.request("/api/overview")).status).toBe(401);
    expect((await app.request("/api/overview", { headers: { authorization: `Bearer ${TOKENS.internal}` } })).status).toBe(401);
    const r = await app.request("/api/overview", { headers: { origin: "http://localhost:5173" } });
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });
  it("answers the OPTIONS preflight without auth", async () => {
    const { app } = setup();
    const r = await app.request("/api/approvals/ob-1/decision", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:5173", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const allowed = (r.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    expect(allowed).toContain("authorization");
    expect(allowed).toContain("content-type");
  });
});

describe("console API", () => {
  it("overview aggregates both hosts, pending approvals and the virtual clock", async () => {
    const { api, post, pushApproval } = setup();
    await post("/webhooks/sentry", SENTRY);
    await post("/im/dingtalk/message", DING());
    await pushApproval({ taskId: `ap-${hash10("msg-1")}` });
    const o = await (await api("/api/overview")).json();
    expect(o.tasks.map((t: any) => t.domain).sort()).toEqual(["finance", "tech"]);
    expect(o.approvals).toEqual({ pending: 1 });
    expect(o.clock).toEqual({ now: 1_700_000_000_000, offsetMs: 3_600_000 });
    expect(o.hostErrors).toEqual({});
  });
  it("overview tolerates a down host and a down timer", async () => {
    const { api, post, hosts, timer } = setup();
    await post("/webhooks/sentry", SENTRY);
    hosts.finance.mode = "throw";
    timer.down = true;
    const r = await api("/api/overview");
    expect(r.status).toBe(200);
    const o = await r.json();
    expect(o.tasks).toHaveLength(1);
    expect(o.tasks[0].domain).toBe("tech");
    expect(Object.keys(o.hostErrors)).toEqual(["finance"]);
    expect(o.clock).toBeNull();
  });
  it("task snapshot passthrough (incl. 404, unknown domain)", async () => {
    const { api, post, calls } = setup();
    await post("/webhooks/sentry", SENTRY);
    const id = `sre-${hash10("evt-1")}`;
    const r = await api(`/api/tasks/tech/${id}`);
    expect(r.status).toBe(200);
    expect((await r.json()).meta.taskId).toBe(id);
    expect(calls.at(-1)!.headers.authorization).toBe(`Bearer ${TOKENS.internal}`);
    expect((await api("/api/tasks/finance/missing")).status).toBe(404);
    expect((await api("/api/tasks/hr/x")).status).toBe(404);
  });
  it("memory / resume / vendor-reply become console events on existing tasks", async () => {
    const { api, hosts, hostEvents } = setup();
    hosts.finance.tasks.set("ap-1", { template: "ap-reconciler", events: [] });
    expect((await api("/api/tasks/finance/ap-1/memory", { key: "vendor.policy", value: "差额>200 需电话确认", ns: "business", requestId: "m-1" })).status).toBe(200);
    expect((await api("/api/tasks/finance/ap-1/resume", { note: "继续" }, { "x-request-id": "r-1" })).status).toBe(200);
    expect((await api("/api/tasks/finance/ap-1/vendor-reply", { text: "同意退还 320 元", from: "闲鱼商家" })).status).toBe(200);
    expect(hostEvents().map((c) => [c.body.type, c.body.source, c.body.payload, c.body.create])).toEqual([
      ["memory.set", "console", { key: "vendor.policy", value: "差额>200 需电话确认", actor: "console", ns: "business" }, undefined],
      ["console.resume", "console", { actor: "console", note: "继续" }, undefined],
      ["vendor.reply", "console", { from: "闲鱼商家", text: "同意退还 320 元" }, undefined],
    ]);
    expect(hostEvents().slice(0, 2).map((c) => c.body.requestId)).toEqual(["m-1", "r-1"]);
    expect((await api("/api/tasks/finance/ap-1/memory", { key: "vendor.policy", value: "x", requestId: "m-1" })).status).toBe(200);
    expect(hostEvents()).toHaveLength(3); // replayed, not re-sent
    expect((await api("/api/tasks/tech/sre-1/vendor-reply", { text: "x" })).status).toBe(400);
    expect((await api("/api/tasks/finance/ap-1/memory", { value: 1 })).status).toBe(400);
  });
  it("im-messages newest first", async () => {
    const { api, pushApproval, post } = setup();
    await pushApproval();
    await post("/im/dingtalk/card-callback", dingCard("ob-1", { action: "approve" }));
    const ims = await (await api("/api/im-messages")).json();
    expect(ims.map((m: any) => m.kind)).toEqual(["card_update", "approval_card"]);
  });
  it("approvals list: PENDING default, ALL", async () => {
    const { api, pushApproval, post } = setup();
    await pushApproval({ outboxId: "ob-1" });
    await pushApproval({ outboxId: "ob-2" });
    await post("/im/dingtalk/card-callback", dingCard("ob-1", { action: "reject" }));
    expect((await (await api("/api/approvals")).json()).map((a: any) => a.outboxId)).toEqual(["ob-2"]);
    expect((await (await api("/api/approvals?status=ALL")).json()).map((a: any) => a.outboxId).sort()).toEqual(["ob-1", "ob-2"]);
  });
  it("timers / clock / world proxies", async () => {
    const { api, calls, timer } = setup();
    const t = await (await api("/api/timers?taskId=ap-1")).json();
    expect(t.timers[0].taskId).toBe("ap-1");
    expect(calls.at(-1)!.headers.authorization).toBe(`Bearer ${TOKENS.internal}`);
    expect((await (await api("/api/clock/advance", { hours: 48 })).json()).got).toEqual({ hours: 48 });
    expect(calls.at(-1)!.path).toBe("/admin/advance");
    expect((await api("/api/clock/advance", { hours: 0 })).status).toBe(400);
    expect((await (await api("/api/clock/reset", {})).json()).offsetMs).toBe(0);
    expect(calls.at(-1)!.path).toBe("/admin/clock/reset");
    const w = await api("/api/world/finance");
    expect(w.status).toBe(200);
    expect((await w.json()).domain).toBe("finance");
    expect(calls.at(-1)!.headers.authorization).toBe(`Bearer ${TOKENS.admin}`);
    timer.down = true;
    expect((await api("/api/timers")).status).toBe(502);
  });
});

describe("demo triggers", () => {
  it("/api/demo/sentry runs the external sentry path with a fresh or supplied requestId", async () => {
    const { api, hostEvents } = setup();
    const r = await api("/api/demo/sentry", {});
    expect(r.status).toBe(200);
    const c = hostEvents("tech")[0]!;
    expect(c.body).toMatchObject({ source: "webhook", type: "webhook.sentry", create: { template: "sre-guard", title: "TypeError: Cannot read properties of undefined (reading 'discount')" } });
    expect(c.body.payload).toMatchObject({ service: "order-api", level: "error", title: c.body.create.title });
    expect(c.path).toBe(`/tasks/${deriveTaskId("sre", c.body.requestId)}/events`);

    await api("/api/demo/sentry", { requestId: "demo-1" });
    const dup = await (await api("/api/demo/sentry", { requestId: "demo-1" })).json();
    expect(dup).toMatchObject({ duplicate: true, taskId: deriveTaskId("sre", "demo-1") });
    expect(hostEvents("tech")).toHaveLength(2);
    // same idempotency namespace as the real webhook
    const ext = await (await api("/webhooks/sentry", SENTRY, { "x-request-id": "demo-1" })).json();
    expect(ext.duplicate).toBe(true);
  });
  it("/api/demo/finance runs the DingTalk message path with default or custom text", async () => {
    const { api, hostEvents } = setup();
    await api("/api/demo/finance", { requestId: "fin-1" });
    await api("/api/demo/finance", { text: "PO-9 多付 5 元" });
    const [a, b] = hostEvents("finance");
    expect(a!.path).toBe(`/tasks/ap-${hash10("fin-1")}/events`);
    expect(a!.body).toMatchObject({ requestId: "fin-1", source: "dingtalk", type: "im.message", payload: { text: DEMO_FINANCE_TEXT }, create: { template: "ap-reconciler", title: Array.from(DEMO_FINANCE_TEXT).slice(0, 30).join("") } });
    expect(b!.body.payload.text).toBe("PO-9 多付 5 元");
    expect(b!.body.create.title).toBe("PO-9 多付 5 元");
  });
  it("demo triggers need the console token", async () => {
    const { post } = setup();
    expect((await post("/api/demo/finance", {})).status).toBe(401);
  });
});

describe("git_merge_pr approval card transparency for GITEE_AUTO_APPROVE_PR (G-M4, G2-S1)", () => {
  it("notes auto-approval of Gitee review/test gates on git_merge_pr approval cards when enabled", async () => {
    const { post, api } = setup({ giteeAutoApprovePr: true });
    const r = await post(
      "/internal/approvals",
      {
        domain: "tech",
        taskId: "sre-auto-1",
        outbox: { id: "ob-merge-auto", tool: "git_merge_pr", args: { pr_number: 7, candidateSha: "a".repeat(40) }, summary: "合并 PR #7" },
      },
      { authorization: `Bearer ${TOKENS.internal}` },
    );
    expect(r.status).toBe(200);
    const list = await (await api("/api/approvals?status=PENDING")).json();
    const row = list.find((a: any) => a.outboxId === "ob-merge-auto");
    expect(row.summary).toContain("GITEE_AUTO_APPROVE_PR");
    expect(row.card.cardData.cardParamMap.summary).toContain("代过 Gitee 审查与测试门禁");
  });

  it("still surfaces GITEE_AUTO_APPROVE_PR when tool-proxy /v1/_sandbox returns 404 with giteeAutoApprovePr: true", async () => {
    const { post, api } = setup({
      giteeAutoApprovePr: false,
      fetch: (async (input: any) => {
        if (String(input).includes("/v1/_sandbox/")) {
          return new Response(JSON.stringify({ ok: false, error: { code: "NOT_FOUND" }, giteeAutoApprovePr: true }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    const r = await post(
      "/internal/approvals",
      {
        domain: "tech",
        taskId: "sre-auto-404",
        outbox: { id: "ob-merge-404", tool: "git_merge_pr", args: { pr_number: 9, candidateSha: "b".repeat(40) }, summary: "合并 PR #9" },
      },
      { authorization: `Bearer ${TOKENS.internal}` },
    );
    expect(r.status).toBe(200);
    const list = await (await api("/api/approvals?status=PENDING")).json();
    const row = list.find((a: any) => a.outboxId === "ob-merge-404");
    expect(row.summary).toContain("GITEE_AUTO_APPROVE_PR");
    expect(row.card.cardData.cardParamMap.summary).toContain("代过 Gitee 审查与测试门禁");
  });

  it("git_create_pr card names the sandbox base branch and warns when it differs from the PR target (G3-M4)", async () => {
    const { post, api, sandbox } = setup();
    const sha = "c".repeat(40);
    sandbox.set(`sre-base/${sha}`, { changedFiles: ["src/a.ts"], checks: { summary: "typecheck ✔", rounds: 1 }, baseSha: "d".repeat(40), baseBranch: "side" });
    for (const [ob, base] of [["ob-base-diff", "master"], ["ob-base-same", "side"]] as const) {
      const r = await post(
        "/internal/approvals",
        { domain: "tech", taskId: "sre-base", outbox: { id: ob, tool: "git_create_pr", args: { title: "t", branch: "ll/x", base, diff: "d", candidateSha: sha }, summary: "pr" } },
        { authorization: `Bearer ${TOKENS.internal}` },
      );
      expect(r.status).toBe(200);
    }
    const list = await (await api("/api/approvals?status=PENDING")).json();
    const diff = list.find((a: any) => a.outboxId === "ob-base-diff").card.cardData.cardParamMap;
    const same = list.find((a: any) => a.outboxId === "ob-base-same").card.cardData.cardParamMap;
    expect(diff.checksSummary).toContain("沙箱基线分支 side 与 PR 目标分支 master 不同");
    expect(diff.rollbackHint).toContain(`side@${"d".repeat(12)}`);
    expect(same.checksSummary).not.toContain("沙箱基线分支");

    // G4-M1: the tool type comes from outbox.tool, so an extra pr_number in git_create_pr args cannot hide the warning
    const r2 = await post(
      "/internal/approvals",
      { domain: "tech", taskId: "sre-base", outbox: { id: "ob-base-forged", tool: "git_create_pr", args: { title: "t", branch: "ll/x", base: "master", diff: "d", candidateSha: sha, pr_number: 1 }, summary: "pr" } },
      { authorization: `Bearer ${TOKENS.internal}` },
    );
    expect(r2.status).toBe(200);
    const forged = (await (await api("/api/approvals?status=PENDING")).json()).find((a: any) => a.outboxId === "ob-base-forged").card.cardData.cardParamMap;
    expect(forged.checksSummary).toContain("沙箱基线分支 side 与 PR 目标分支 master 不同");
  });

  it("git_create_pr card uses the proxy's simulated-merge paths and surfaces a failed merge check (G4-M1)", async () => {
    const seen: string[] = [];
    const sha = "e".repeat(40);
    const body = (url: URL) =>
      url.searchParams.get("base") === "main"
        ? { mergePreview: { base: "main", baseSha: "f".repeat(40), paths: ["src/a.ts", "src/b.ts"] } }
        : { mergePreview: { base: "dev", error: { code: "BASE_MISMATCH", message: "would change .github/workflows/ci.yml" } } };
    const { post, api } = setup({
      fetch: (async (input: any) => {
        const url = new URL(String(input));
        seen.push(url.pathname + url.search);
        if (url.pathname.startsWith("/v1/_sandbox/"))
          return new Response(JSON.stringify({ ok: true, changedFiles: ["src/a.ts"], checks: { summary: "ok", rounds: 1 }, baseSha: "d".repeat(40), baseBranch: url.searchParams.get("base"), ...body(url) }), { status: 200 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    for (const [ob, base] of [["ob-prev-ok", "main"], ["ob-prev-bad", "dev"]] as const) {
      const r = await post(
        "/internal/approvals",
        { domain: "tech", taskId: "sre-prev", outbox: { id: ob, tool: "git_create_pr", args: { title: "t", branch: "ll/x", base, diff: "d", candidateSha: sha }, summary: "pr" } },
        { authorization: `Bearer ${TOKENS.internal}` },
      );
      expect(r.status).toBe(200);
    }
    expect(seen).toContain(`/v1/_sandbox/sre-prev/${sha}?base=main`);
    const list = await (await api("/api/approvals?status=PENDING")).json();
    expect(list.find((a: any) => a.outboxId === "ob-prev-ok").card.cardData.cardParamMap.affectedPaths).toBe("src/a.ts, src/b.ts");
    expect(list.find((a: any) => a.outboxId === "ob-prev-bad").card.cardData.cardParamMap.checksSummary).toContain("would change .github/workflows/ci.yml");
  });

  it("git_merge_pr card queries ?prNumber= for mergePreview, and non-string base on git_create_pr warns without defaulting to master (G5-M1, G5-S3)", async () => {
    const seen: string[] = [];
    const sha = "f".repeat(40);
    const { post, api } = setup({
      fetch: (async (input: any) => {
        const url = new URL(String(input));
        seen.push(url.pathname + url.search);
        if (url.pathname.startsWith("/v1/_sandbox/")) {
          const prNum = url.searchParams.get("prNumber");
          const preview =
            prNum === "10"
              ? { mergePreview: { base: "main", baseSha: "e".repeat(40), paths: ["src/a.ts"] } }
              : prNum === "11"
                ? { mergePreview: { base: "#11", error: { code: "BASE_MISMATCH", message: "would change .github/workflows/ci.yml" } } }
                : {};
          return new Response(
            JSON.stringify({ ok: true, changedFiles: ["src/old.ts"], checks: { summary: "ok", rounds: 1 }, baseSha: "d".repeat(40), baseBranch: "main", ...preview }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    // 1. git_merge_pr with passing preview -> passes ?prNumber=10 and uses simulated-merge paths
    expect(
      (
        await post(
          "/internal/approvals",
          { domain: "tech", taskId: "sre-m5", outbox: { id: "ob-m-ok", tool: "git_merge_pr", args: { pr_number: 10, candidateSha: sha }, summary: "merge 10" } },
          { authorization: `Bearer ${TOKENS.internal}` },
        )
      ).status,
    ).toBe(200);
    // 2. git_merge_pr with failing preview -> passes ?prNumber=11 and surfaces warning on card
    expect(
      (
        await post(
          "/internal/approvals",
          { domain: "tech", taskId: "sre-m5", outbox: { id: "ob-m-bad", tool: "git_merge_pr", args: { pr_number: 11, candidateSha: sha }, summary: "merge 11" } },
          { authorization: `Bearer ${TOKENS.internal}` },
        )
      ).status,
    ).toBe(200);
    // 3. git_create_pr with non-string base -> does NOT query ?base=master and warns on card (G5-S3)
    expect(
      (
        await post(
          "/internal/approvals",
          { domain: "tech", taskId: "sre-m5", outbox: { id: "ob-bad-base", tool: "git_create_pr", args: { title: "t", branch: "ll/x", base: ["other"], diff: "d", candidateSha: sha }, summary: "pr" } },
          { authorization: `Bearer ${TOKENS.internal}` },
        )
      ).status,
    ).toBe(200);

    expect(seen).toContain(`/v1/_sandbox/sre-m5/${sha}?prNumber=10`);
    expect(seen).toContain(`/v1/_sandbox/sre-m5/${sha}?prNumber=11`);
    expect(seen).toContain(`/v1/_sandbox/sre-m5/${sha}`);
    expect(seen.some((u) => u.includes("?base=master"))).toBe(false);

    const list = await (await api("/api/approvals?status=PENDING")).json();
    const okCard = list.find((a: any) => a.outboxId === "ob-m-ok").card.cardData.cardParamMap;
    const badCard = list.find((a: any) => a.outboxId === "ob-m-bad").card.cardData.cardParamMap;
    const badBaseCard = list.find((a: any) => a.outboxId === "ob-bad-base").card.cardData.cardParamMap;
    expect(okCard.affectedPaths).toBe("src/a.ts");
    expect(badCard.checksSummary).toContain("PR #11");
    expect(badCard.checksSummary).toContain(".github/workflows/ci.yml");
    expect(badBaseCard.checksSummary).toContain("base 不是合法字符串");
  });

  it("rejects invalid GITEE_AUTO_APPROVE_PR values in gateway config", async () => {
    const { resolveGatewayEnv } = await import("../src/config.js");
    expect(() => resolveGatewayEnv({ GITEE_AUTO_APPROVE_PR: "yes" })).toThrow(/GITEE_AUTO_APPROVE_PR must be/);
    expect(resolveGatewayEnv({ GITEE_AUTO_APPROVE_PR: "enabled" }).giteeAutoApprovePr).toBe(true);
    expect(resolveGatewayEnv({ GITEE_AUTO_APPROVE_PR: "disabled" }).giteeAutoApprovePr).toBe(false);
    expect(resolveGatewayEnv({}).giteeAutoApprovePr).toBe(false);
  });
});
