import { describe, expect, it } from "vitest";
import {
  argsPreview, normalizeDingTalkCardAction, normalizeDingTalkMessage, normalizeSentry, normalizeWeComCardAction,
  normalizeWeComMessage, renderDingTalkApprovalCard,
} from "../src/index.js";

describe("DingTalk adapters", () => {
  it("normalises a robot text message (trims @mention whitespace)", () => {
    const n = normalizeDingTalkMessage({ msgId: "m1", conversationId: "cid1", senderNick: "王会计", senderStaffId: "s1", msgtype: "text", text: { content: "  对账 PO-1 \n" } });
    expect(n).toEqual({ ok: true, value: { channel: "dingtalk", nativeId: "m1", sender: "王会计", text: "对账 PO-1", conversationId: "cid1", msgId: "m1" } });
  });
  it("ignores non-text messages, rejects empty text", () => {
    const pic = normalizeDingTalkMessage({ msgId: "m", msgtype: "picture" });
    expect(pic.ok).toBe(false);
    expect(pic.ok === false && pic.ignore).toBe(true);
    const empty = normalizeDingTalkMessage({ msgId: "m", msgtype: "text", text: { content: "  " } });
    expect(empty.ok === false && !empty.ignore).toBe(true);
  });
  it("normalises a card callback with JSON-string content", () => {
    const content = JSON.stringify({ cardPrivateData: { params: { action: "reject", note: "金额不对", resume: false } } });
    expect(normalizeDingTalkCardAction({ outTrackId: "ob-1", userId: "u1", callbackId: "cb1", content })).toEqual({
      ok: true, value: { channel: "dingtalk", nativeId: "cb1", outboxId: "ob-1", action: "reject", actor: "u1", note: "金额不对", resume: false },
    });
    const approve = normalizeDingTalkCardAction({ outTrackId: "ob-1", userId: "u1", content: { cardPrivateData: { params: { action: "approve" } } } });
    expect(approve).toEqual({ ok: true, value: { channel: "dingtalk", nativeId: null, outboxId: "ob-1", action: "approve", actor: "u1" } });
  });
  it("rejects bad card callbacks", () => {
    expect(normalizeDingTalkCardAction({ userId: "u" }).ok).toBe(false);
    expect(normalizeDingTalkCardAction({ outTrackId: "o", content: "{not json" }).ok).toBe(false);
    expect(normalizeDingTalkCardAction({ outTrackId: "o", content: JSON.stringify({ cardPrivateData: { params: { action: "maybe" } } }) }).ok).toBe(false);
  });
});

describe("WeCom adapters", () => {
  it("normalises a text message (sender doubles as conversation)", () => {
    expect(normalizeWeComMessage({ MsgId: 123456, FromUserName: "zhangsan", Content: "核对 PO-2", MsgType: "text" })).toEqual({
      ok: true, value: { channel: "wecom", nativeId: "123456", sender: "zhangsan", text: "核对 PO-2", conversationId: "zhangsan", msgId: "123456" },
    });
    const ev = normalizeWeComMessage({ MsgType: "event" });
    expect(ev.ok === false && ev.ignore).toBe(true);
  });
  it("normalises a card EventKey (outbox ids may contain colons)", () => {
    expect(normalizeWeComCardAction({ EventKey: "approve:ob:42", FromUserName: "lisi", TaskId: "t-9" })).toEqual({
      ok: true, value: { channel: "wecom", nativeId: "t-9", outboxId: "ob:42", action: "approve", actor: "lisi" },
    });
    expect(normalizeWeComCardAction({ EventKey: "approve:" }).ok).toBe(false);
    expect(normalizeWeComCardAction({ EventKey: "delete:ob1" }).ok).toBe(false);
  });
});

describe("Sentry adapter", () => {
  it("accepts the flat contract shape", () => {
    const flat = { event_id: "e1", title: "T", service: "order-api", level: "error", culprit: "c", message: "m" };
    expect(normalizeSentry(flat)).toEqual({ ok: true, value: flat });
  });
  it("accepts a Sentry-style nested webhook with tag pairs", () => {
    const n = normalizeSentry({ data: { event: { event_id: "e2", title: "NPE", level: "fatal", culprit: "fn", logentry: { formatted: "boom" }, tags: [["service", "pay-api"]] } } });
    expect(n).toEqual({ ok: true, value: { event_id: "e2", title: "NPE", service: "pay-api", level: "fatal", culprit: "fn", message: "boom" } });
  });
  it("requires a title or message", () => {
    expect(normalizeSentry({ event_id: "e" }).ok).toBe(false);
  });
});

describe("renderDingTalkApprovalCard", () => {
  const input = { outboxId: "ob-7", domain: "finance", taskId: "ap-1", tool: "send_vendor_email", args: { to: "v@x", body: "差额 320 元" }, summary: "发送差额邮件" };
  it("renders title, summary, tool, args preview and the two buttons", () => {
    const card = renderDingTalkApprovalCard(input);
    expect(card.outTrackId).toBe("ob-7");
    expect(card.cardData.cardParamMap).toMatchObject({ title: "【需要审批】send_vendor_email", summary: "发送差额邮件", tool: "send_vendor_email", status: "PENDING" });
    expect(card.cardData.cardParamMap.argsPreview).toContain('"to": "v@x"');
    const text = JSON.stringify(card.card.contents);
    expect(text).toContain("发送差额邮件");
    expect(text).toContain("send_vendor_email");
    const actions = (card.card.contents.at(-1) as any).actions;
    expect(actions.map((a: any) => a.label.text)).toEqual(["同意执行", "拒绝并纠偏"]);
    expect(actions.map((a: any) => a.params.action)).toEqual(["approve", "reject"]);
    expect(actions.every((a: any) => a.disabled === false)).toBe(true);
  });
  it("disables buttons once decided and shows who decided", () => {
    const card = renderDingTalkApprovalCard({ ...input, status: "REJECTED", decidedBy: "王会计", decisionNote: "先电话确认" });
    const actions = (card.card.contents.at(-1) as any).actions;
    expect(actions.every((a: any) => a.disabled)).toBe(true);
    expect(JSON.stringify(card.card.contents)).toContain("先电话确认");
  });
  it("truncates long args previews", () => {
    const p = argsPreview({ blob: "x".repeat(2000) }, 100);
    expect(p.length).toBe(100);
    expect(p.endsWith("…")).toBe(true);
  });
});
