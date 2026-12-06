/**
 * Pure normalisers: vendor payload shapes (Sentry, DingTalk, WeCom) -> one internal shape.
 * No I/O here; signature verification is a TODO hook in the gateway.
 */

export type Channel = "dingtalk" | "wecom";

/** Normalised inbound chat message. `nativeId` is the vendor's message id (fallback requestId). */
export interface InboundText {
  channel: Channel;
  nativeId: string | null;
  sender: string;
  text: string;
  conversationId: string;
  msgId: string | null;
}

/** Normalised approval-card button press. `nativeId` is the vendor's callback id (fallback requestId). */
export interface CardAction {
  channel: Channel;
  nativeId: string | null;
  outboxId: string;
  action: "approve" | "reject";
  actor: string;
  note?: string;
  resume?: boolean;
}

export interface SentryEvent {
  event_id: string | null;
  title: string;
  service: string;
  level: string;
  culprit: string;
  message: string;
}

export type Normalised<T> = { ok: true; value: T } | { ok: false; error: string; ignore?: boolean };

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : typeof v === "number" ? String(v) : null);

// ---------------------------------------------------------------- Sentry

/** Accepts the flat contract shape or a Sentry-style `{data:{event:{…, tags}}}` webhook. */
export function normalizeSentry(body: any): Normalised<SentryEvent> {
  if (!body || typeof body !== "object") return { ok: false, error: "body must be a JSON object" };
  const ev = body.data?.event ?? body.event ?? body;
  const tags: Record<string, string> = Array.isArray(ev.tags)
    ? Object.fromEntries(ev.tags.filter((t: unknown) => Array.isArray(t)).map((t: unknown[]) => [String(t[0]), String(t[1])]))
    : ev.tags && typeof ev.tags === "object" ? ev.tags : {};
  const message = str(ev.message) ?? str(ev.logentry?.formatted) ?? "";
  const title = str(ev.title) ?? str(body.title) ?? (message || null);
  if (!title) return { ok: false, error: "sentry event has no title" };
  return {
    ok: true,
    value: {
      event_id: str(ev.event_id) ?? str(ev.id) ?? str(body.event_id) ?? null,
      title,
      service: str(ev.service) ?? str(tags.service) ?? str(body.project) ?? str(ev.project) ?? "unknown",
      level: str(ev.level) ?? "error",
      culprit: str(ev.culprit) ?? "",
      message,
    },
  };
}

// ---------------------------------------------------------------- DingTalk

/** DingTalk robot callback: `{msgId,conversationId,senderNick,senderStaffId,msgtype:"text",text:{content}}` */
export function normalizeDingTalkMessage(body: any): Normalised<InboundText> {
  if (!body || typeof body !== "object") return { ok: false, error: "body must be a JSON object" };
  if (body.msgtype !== "text") return { ok: false, error: `unsupported msgtype: ${String(body.msgtype)}`, ignore: true };
  const text = (str(body.text?.content) ?? "").trim();
  if (!text) return { ok: false, error: "empty text" };
  const msgId = str(body.msgId);
  return {
    ok: true,
    value: {
      channel: "dingtalk",
      nativeId: msgId,
      sender: str(body.senderNick) ?? str(body.senderStaffId) ?? str(body.senderId) ?? "unknown",
      text,
      conversationId: str(body.conversationId) ?? str(body.openConversationId) ?? "",
      msgId,
    },
  };
}

/** Who clicked a card button, across the field names DingTalk uses (userId / staffId / senderStaffId / operatorUserId). */
export function cardActorOf(body: any): string | undefined {
  return str(body?.userId) ?? str(body?.staffId) ?? str(body?.senderStaffId) ?? str(body?.operatorUserId) ?? undefined;
}

/**
 * DingTalk interactive-card callback:
 * `{outTrackId, userId, callbackId?, content:"{\"cardPrivateData\":{\"params\":{action,note,resume}}}"}`
 */
export function normalizeDingTalkCardAction(body: any): Normalised<CardAction> {
  if (!body || typeof body !== "object") return { ok: false, error: "body must be a JSON object" };
  const outboxId = str(body.outTrackId) ?? str(body.out_track_id);
  if (!outboxId) return { ok: false, error: "outTrackId required" };
  let content: any = body.content;
  if (typeof content === "string") {
    try {
      content = JSON.parse(content);
    } catch {
      return { ok: false, error: "content is not valid JSON" };
    }
  }
  // Tolerate the shapes DingTalk uses across card versions: params under cardPrivateData / private / top level,
  // the action either as params.action or as the clicked button id in actionIds.
  const priv = content?.cardPrivateData ?? content?.privateData ?? content ?? {};
  const params = priv?.params ?? content?.params ?? content?.value ?? {};
  const fromIds = Array.isArray(priv?.actionIds) ? priv.actionIds.map(String).find((x: string) => /approve|reject/.test(x)) : undefined;
  const rawAction = params.action ?? fromIds;
  const action = typeof rawAction === "string" ? (/reject/.test(rawAction) ? "reject" : /approve/.test(rawAction) ? "approve" : rawAction) : rawAction;
  if (action !== "approve" && action !== "reject") return { ok: false, error: `bad action: ${String(rawAction)}` };
  const actor = cardActorOf(body) ?? "unknown";
  const out: CardAction = { channel: "dingtalk", nativeId: str(body.callbackId), outboxId, action, actor };
  if (str(params.note)) out.note = String(params.note);
  if (typeof params.resume === "boolean") out.resume = params.resume;
  return { ok: true, value: out };
}

// ---------------------------------------------------------------- WeCom

/** WeCom app message (already decrypted XML -> JSON): `{MsgId,FromUserName,Content,MsgType:"text"}` */
export function normalizeWeComMessage(body: any): Normalised<InboundText> {
  if (!body || typeof body !== "object") return { ok: false, error: "body must be a JSON object" };
  if (body.MsgType !== "text") return { ok: false, error: `unsupported MsgType: ${String(body.MsgType)}`, ignore: true };
  const text = (str(body.Content) ?? "").trim();
  if (!text) return { ok: false, error: "empty Content" };
  const msgId = str(body.MsgId);
  const from = str(body.FromUserName) ?? "unknown";
  // WeCom app messages are 1:1 with the app, so the sender doubles as the conversation id.
  return { ok: true, value: { channel: "wecom", nativeId: msgId, sender: from, text, conversationId: from, msgId } };
}

/** WeCom template-card event: `{EventKey:"approve:<outboxId>"|"reject:<outboxId>",FromUserName,TaskId}` */
export function normalizeWeComCardAction(body: any): Normalised<CardAction> {
  if (!body || typeof body !== "object") return { ok: false, error: "body must be a JSON object" };
  const key = str(body.EventKey) ?? "";
  const i = key.indexOf(":");
  const action = i > 0 ? key.slice(0, i) : "";
  const outboxId = i > 0 ? key.slice(i + 1) : "";
  if ((action !== "approve" && action !== "reject") || !outboxId) return { ok: false, error: `bad EventKey: ${key}` };
  return { ok: true, value: { channel: "wecom", nativeId: str(body.TaskId), outboxId, action, actor: str(body.FromUserName) ?? "unknown" } };
}

// ---------------------------------------------------------------- outbound card

export interface ApprovalCardInput {
  outboxId: string;
  domain: string;
  taskId: string;
  tool: string;
  args: unknown;
  summary: string;
  status?: string;
  decidedBy?: string | null;
  decisionNote?: string | null;
  callbackType?: "STREAM" | "HTTP";
  expiresAt?: number | null;
  artifactHash?: string | null;
  checksSummary?: string | null;
  rollbackHint?: string | null;
  affectedPaths?: string[] | null;
}

export const DINGTALK_CARD_TEMPLATE_ID = "ll-agent.approval.v1";

export function argsPreview(args: unknown, max = 400): string {
  let s: string;
  try {
    s = JSON.stringify(args ?? null, null, 2) ?? "null";
  } catch {
    s = String(args);
  }
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const DOMAIN_LABEL: Record<string, string> = { tech: "技术运维 (SRE)", finance: "财务对账 (AP)" };
const STATUS_LABEL: Record<string, string> = { PENDING: "⏳ 待审批", APPROVED: "✅ 已同意", REJECTED: "❌ 已拒绝", EXPIRED: "⌛ 已过期" };

/**
 * DingTalk interactive card (互动卡片, `/v1.0/card/instances` shape): template id + outTrackId + cardParamMap,
 * plus the rendered card body so the mock IM console can display it. Button presses come back via Stream
 * (`callbackType: "STREAM"`) or `/im/dingtalk/card-callback` with `outTrackId` = outbox id.
 */
export function renderDingTalkApprovalCard(a: ApprovalCardInput) {
  const status = a.status ?? "PENDING";
  const title = `【需要审批】${a.tool}`;
  const preview = argsPreview(a.args);
  const pending = status === "PENDING";
  const hitlLines: { type: string; text: string }[] = [];
  if (a.affectedPaths?.length) hitlLines.push({ type: "markdown", text: `**影响范围**：\`${a.affectedPaths.join("`, `")}\`` });
  if (a.artifactHash) hitlLines.push({ type: "markdown", text: `**产物锚点**：\`${a.artifactHash}\`` });
  if (a.checksSummary) hitlLines.push({ type: "markdown", text: `**机器检查**：${a.checksSummary}` });
  if (a.expiresAt) hitlLines.push({ type: "markdown", text: `**有效期至**：${new Date(a.expiresAt).toISOString()}` });
  if (a.rollbackHint) hitlLines.push({ type: "markdown", text: `**回滚方式**：${a.rollbackHint}` });

  return {
    cardTemplateId: DINGTALK_CARD_TEMPLATE_ID,
    outTrackId: a.outboxId,
    callbackType: a.callbackType ?? "STREAM",
    callbackRouteKey: "ll-gateway-card-callback",
    cardData: {
      cardParamMap: {
        title,
        summary: a.summary,
        domain: a.domain,
        taskId: a.taskId,
        tool: a.tool,
        argsPreview: preview,
        status,
        decidedBy: a.decidedBy ?? "",
        decisionNote: a.decisionNote ?? "",
        expiresAt: a.expiresAt ? String(a.expiresAt) : "",
        artifactHash: a.artifactHash ?? "",
        checksSummary: a.checksSummary ?? "",
        rollbackHint: a.rollbackHint ?? "",
        affectedPaths: a.affectedPaths?.join(", ") ?? "",
      },
    },
    imGroupOpenSpaceModel: { supportForward: false },
    card: {
      config: { autoLayout: true, enableForward: false },
      header: { title: { type: "text", text: title }, subtitle: { type: "text", text: DOMAIN_LABEL[a.domain] ?? a.domain } },
      contents: [
        { type: "markdown", text: `**摘要**：${a.summary || "（无）"}` },
        { type: "markdown", text: `**任务**：\`${a.taskId}\`　**工具**：\`${a.tool}\`` },
        { type: "markdown", text: `**参数预览**\n\`\`\`json\n${preview}\n\`\`\`` },
        ...hitlLines,
        { type: "divider" },
        { type: "markdown", text: `**状态**：${STATUS_LABEL[status] ?? status}${a.decidedBy ? `（${a.decidedBy}）` : ""}${a.decisionNote ? `\n> ${a.decisionNote}` : ""}` },
        {
          type: "action",
          actions: [
            {
              type: "button",
              id: "approve",
              label: { type: "text", text: "同意执行" },
              status: "primary",
              disabled: !pending,
              actionType: "request",
              params: { action: "approve", outboxId: a.outboxId },
            },
            {
              type: "button",
              id: "reject",
              label: { type: "text", text: "拒绝并纠偏" },
              status: "warning",
              disabled: !pending,
              actionType: "request",
              params: { action: "reject", outboxId: a.outboxId, note: "", resume: true },
              input: { name: "note", placeholder: "请输入纠偏意见（将回传给 Agent）" },
            },
          ],
        },
      ],
    },
  };
}
