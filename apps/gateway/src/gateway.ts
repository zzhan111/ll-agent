import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { approvalProof, type InboundEvent, type OutboxRow } from "@ll/durable-kernel";
import {
  normalizeDingTalkCardAction,
  normalizeDingTalkMessage,
  normalizeSentry,
  normalizeWeComCardAction,
  normalizeWeComMessage,
  renderDingTalkApprovalCard,
  type CardAction,
  type Channel,
  type InboundText,
  type Normalised,
} from "./adapters.js";
import {
  DEFAULT_SIGNATURE_MAX_SKEW_MS,
  lookupToken,
  tokenEquals,
  verifyDingTalkSignature,
  verifySentrySignature,
  verifyWeComSignature,
} from "./signatures.js";
import type { Domain, GatewayDb, MachineFacts } from "./db.js";
import type { DingTalkCardTransport } from "./dingtalk-stream.js";

export interface GatewayConfig {
  db: GatewayDb;
  hosts: Record<Domain, { url: string }>;
  fetch?: typeof fetch;
  /** service <-> service bearer (hosts, timer-service) */
  internalToken: string;
  /** Shared console bearer for /api/* (dev/fixture; actor "console"). Omit to accept only per-operator tokens. */
  consoleToken?: string;
  /** Per-operator console tokens: token -> operator name. The name becomes the actor of console actions. */
  consoleUsers?: Record<string, string>;
  /** Origins allowed to call /api/* from a browser. Default "*" (dev). */
  consoleOrigins?: string[];
  /** Demo/simulation endpoints (/api/demo/*, /api/clock/*, vendor-reply). Default true; off in live. */
  consoleDemo?: boolean;
  /** HMAC key for approval proofs. Shared with the tool proxies only, never with the hosts. */
  approvalSecret: string;
  timerUrl: string;
  proxyUrls: Record<Domain, string>;
  /** tool-proxy admin token for /v1/_world */
  adminToken: string;
  clock?: () => number;
  /** An idempotency row still in progress after this long is treated as a crashed attempt. Default 5 min. */
  inflightTimeoutMs?: number;
  /** Deadline for calls to sibling services (default 30 s). */
  requestTimeoutMs?: number;
  /** Deadline for posting an event to a host, which runs an agent turn (default 11 min). */
  hostEventTimeoutMs?: number;
  /** Approval card expiration window in ms. Default 24 hours. */
  approvalTtlMs?: number;
  /** Approval proof TTL in ms. Default 5 min. */
  proofTtlMs?: number;
  /** External webhook/callback HMAC secrets (fail-closed 401 when unconfigured). */
  externalSecrets?: { sentry?: string; dingtalk?: string; wecom?: string };
  /** Allowed timestamp skew for signed external callbacks in ms. Default 5 min. */
  signatureMaxSkewMs?: number;
  /** Optional DingTalk enterprise corpId anchor (rejects mismatched corpId). */
  dingtalkCorpId?: string;
  /**
   * Card callbacks: "strict" requires corpId in the payload; "when-present" (default) rejects only a different
   * one. Stream callbacks only arrive on our app-authenticated connection, and not every card payload carries it.
   */
  dingtalkCardCorpCheck?: "strict" | "when-present";
  /** Per-domain approver staffId allowlists for IM card callbacks. */
  approvers?: { tech?: string[]; finance?: string[] };
  /** DingTalk conversationIds routed to tech domain (otherwise `/tech`, `[tech]`, `#sre` prefix routes to tech). */
  dingtalkTechConversations?: string[];
  /** DingTalk conversationIds routed to the finance domain. */
  dingtalkFinanceConversations?: string[];
  /**
   * Live inbound gate: only messages from a listed tech/finance conversation create tasks (domain = the list
   * it is in); prefix routing is off. Console demo triggers are exempt (they are authenticated).
   */
  dingtalkStrictInbound?: boolean;
  /** Optional live DingTalk interactive card transport (Stream delivery). */
  cardTransport?: DingTalkCardTransport;
  /** Where live approval cards go: the approval group's openConversationId per domain. */
  approvalTargets?: Partial<Record<Domain, string>>;
  /** Whether the console may decide approvals at all. Default true. */
  consoleCanApprove?: boolean;
  /** Per-domain console operator names allowed to approve (live). Unset = no per-operator check (dev). */
  consoleApprovers?: Partial<Record<Domain, string[]>>;
  /** When true, git_merge_pr approval cards explicitly note that approving will auto-approve Gitee review/test gates. */
  giteeAutoApprovePr?: boolean;
  log?: (msg: string) => void;
}

export const DOMAINS: readonly Domain[] = ["tech", "finance"];
export const isDomain = (d: unknown): d is Domain => d === "tech" || d === "finance";

export const DEMO_SENTRY_TEXT = "TypeError: Cannot read properties of undefined (reading 'discount')";
export const DEMO_FINANCE_TEXT = "闲鱼回收订单 PO-2026-0417，实付 1600 元，比采购单 1280 多出 320 元";

/** Label of the mock IM outbox recipient; live cards go to `approvalTargets`. */
const APPROVER_BY_DOMAIN: Record<Domain, string> = { tech: "sre-oncall", finance: "finance-approvers" };

const NO_MACHINE_FACTS: MachineFacts = { artifactHash: null, affectedPaths: null, checksSummary: null, rollbackHint: null };

/** `<prefix>-<first 10 hex of sha256(requestId)>` */
export function deriveTaskId(prefix: "sre" | "ap", requestId: string): string {
  return `${prefix}-${createHash("sha256").update(requestId).digest("hex").slice(0, 10)}`;
}

/** Realistic Sentry issue-alert payload for the demo trigger. */
export function demoSentryPayload() {
  const eventId = randomBytes(16).toString("hex");
  return {
    action: "triggered",
    data: {
      event: {
        event_id: eventId,
        title: DEMO_SENTRY_TEXT,
        level: "error",
        culprit: "orderTotal(src/orders/service.ts)",
        message: `${DEMO_SENTRY_TEXT}\n    at orderTotal (src/orders/service.ts:6:28)\n    at POST /orders/checkout (src/api/checkout.ts:41:19)`,
        platform: "node",
        environment: "production",
        tags: [["service", "order-api"], ["environment", "production"], ["release", "order-api@3.14.2"]],
      },
      triggered_rule: "NPE spike on order-api",
    },
  };
}

/** Realistic DingTalk robot callback for the demo trigger. */
export function demoDingTalkMessage(text = DEMO_FINANCE_TEXT) {
  return {
    msgId: `msg${randomBytes(12).toString("hex")}`,
    conversationId: "cid-finance-ap-group",
    conversationType: "2",
    senderNick: "财务-王会计",
    senderStaffId: "staff-0417",
    chatbotUserId: "ll-ap-bot",
    msgtype: "text",
    text: { content: text },
    createAt: Date.now(),
  };
}

export interface Result {
  status: number;
  body: any;
}

interface HostCreate {
  template: "sre-guard" | "ap-reconciler";
  title?: string;
}

export function createGatewayApp(cfg: GatewayConfig) {
  return createGatewayRuntime(cfg).app;
}

export function createGatewayRuntime(cfg: GatewayConfig) {
  const db = cfg.db;
  const now = cfg.clock ?? Date.now;
  const doFetch = cfg.fetch ?? fetch;
  const requestTimeoutMs = cfg.requestTimeoutMs ?? 30_000;
  // A host event may run a whole agent turn including a sandbox job (SANDBOX_TIMEOUT_MS, 10 min by default).
  const hostEventTimeoutMs = cfg.hostEventTimeoutMs ?? 11 * 60_000;
  // An in-progress claim is only presumed dead once the call it guards has certainly timed out.
  const staleMs = Math.max(cfg.inflightTimeoutMs ?? 0, hostEventTimeoutMs + 60_000);
  const approvalTtlMs = cfg.approvalTtlMs ?? 24 * 60 * 60_000;
  const proofTtlMs = cfg.proofTtlMs;
  const maxSkewMs = cfg.signatureMaxSkewMs ?? DEFAULT_SIGNATURE_MAX_SKEW_MS;
  const trim = (u: string) => u.replace(/\/+$/, "");
  const internalHeaders = { "content-type": "application/json", authorization: `Bearer ${cfg.internalToken}` };
  const log = cfg.log ?? ((m: string) => console.error(m));
  const errMsg = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);

  // ------------------------------------------------------------------ outbound HTTP

  /** Every outbound call has a deadline, so a half-open host connection cannot hang an inbox lane forever. */
  async function callJson(url: string, init: RequestInit = {}, timeoutMs = requestTimeoutMs): Promise<Result> {
    const r = await doFetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    let body: any = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text };
      }
    }
    return { status: r.status, body };
  }

  const postHostEvent = (domain: Domain, taskId: string, ev: InboundEvent & { create?: HostCreate }) =>
    callJson(`${trim(cfg.hosts[domain].url)}/tasks/${encodeURIComponent(taskId)}/events`, {
      method: "POST",
      headers: internalHeaders,
      body: JSON.stringify(ev),
    }, hostEventTimeoutMs);

  const hostFailure = (h: Result): Result => ({ status: 502, body: { ok: false, error: "HOST_ERROR", hostStatus: h.status, host: h.body } });

  // ------------------------------------------------------------------ idempotency layer

  /**
   * First request stores its final response; a repeat replays it with `duplicate:true` (same status)
   * without running `fn`; a concurrent repeat gets 409. If `fn` throws or yields a 5xx, the claim is
   * released so a retry runs again (the kernel dedupes on requestId, so that is safe).
   */
  async function idempotent(route: string, requestId: string, fn: () => Promise<Result>): Promise<Result> {
    const claim = db.claim(requestId, route, now(), staleMs);
    if (claim.kind === "busy") return { status: 409, body: { ok: false, error: "REQUEST_IN_PROGRESS", requestId } };
    if (claim.kind === "conflict")
      return { status: 422, body: { ok: false, error: "REQUEST_ID_REUSED", message: `requestId already used on ${claim.route}`, requestId } };
    if (claim.kind === "replay") {
      let body: any;
      try {
        body = JSON.parse(claim.response);
      } catch {
        body = { raw: claim.response };
      }
      return { status: claim.statusCode, body: body && typeof body === "object" && !Array.isArray(body) ? { ...body, duplicate: true } : body };
    }
    let r: Result;
    try {
      r = await fn();
    } catch (e) {
      db.release(requestId);
      return { status: 502, body: { ok: false, error: "HOST_UNREACHABLE", message: String((e as Error)?.message ?? e), requestId } };
    }
    if (r.status >= 500) db.release(requestId);
    else db.complete(requestId, r.status, JSON.stringify(r.body));
    return r;
  }

  /** requestId precedence: explicit (header / demo) > body.requestId > adapter-native id. */
  const pickRequestId = (...c: unknown[]): string | null => {
    for (const v of c) if (typeof v === "string" && v.trim()) return v.trim();
    return null;
  };
  const missingRequestId: Result = { status: 400, body: { ok: false, error: "MISSING_REQUEST_ID", message: "x-request-id header, body requestId or a native message id is required" } };
  const badInput = (n: Extract<Normalised<unknown>, { ok: false }>): Result =>
    n.ignore ? { status: 200, body: { ok: true, ignored: true, reason: n.error } } : { status: 400, body: { ok: false, error: "BAD_REQUEST", message: n.error } };

  // ------------------------------------------------------------------ shared flows

  /** Deliver one event to a domain host (creating the task if `create` is given), behind the idempotency layer. */
  function deliver(route: string, o: { requestId: string; domain: Domain; taskId: string; source: string; type: string; payload: unknown; create?: HostCreate }) {
    return idempotent(route, o.requestId, async () => {
      const h = await postHostEvent(o.domain, o.taskId, {
        requestId: o.requestId,
        source: o.source,
        type: o.type,
        payload: o.payload,
        ...(o.create ? { create: o.create } : {}),
      });
      if (h.status >= 500) return hostFailure(h);
      if (h.status < 300 && o.create) db.recordTask(o.taskId, o.domain, o.create.template, o.create.title ?? null, now());
      const hb = h.body && typeof h.body === "object" ? h.body : {};
      return {
        status: h.status,
        body: { ...hb, ok: hb.ok ?? h.status < 300, duplicate: !!hb.duplicate, requestId: o.requestId, domain: o.domain, taskId: o.taskId },
      };
    });
  }

  /** Sentry webhook -> tech task. Used by `/webhooks/sentry` and `/api/demo/sentry`. */
  async function ingestSentry(body: any, explicitRequestId?: string | null): Promise<Result> {
    const n = normalizeSentry(body);
    if (!n.ok) return badInput(n);
    const requestId = pickRequestId(explicitRequestId, body?.requestId, n.value.event_id);
    if (!requestId) return missingRequestId;
    const payload = { ...n.value, event_id: n.value.event_id ?? requestId };
    return deliver("webhooks/sentry", {
      requestId,
      domain: "tech",
      taskId: deriveTaskId("sre", requestId),
      source: "webhook",
      type: "webhook.sentry",
      payload,
      create: { template: "sre-guard", title: n.value.title },
    });
  }

  /** IM text message -> finance or tech task. Used by `/im/{dingtalk,wecom}/message`, Stream, and `/api/demo/finance`. */
  async function ingestImMessage(
    channel: Channel,
    body: any,
    explicitRequestId?: string | null,
    o: { trusted?: boolean; fallbackRequestId?: string | null } = {},
  ): Promise<Result> {
    if (channel === "dingtalk" && cfg.dingtalkCorpId && !o.trusted) {
      const corp = body?.senderCorpId ?? body?.corpId;
      if (corp !== cfg.dingtalkCorpId) {
        return { status: 403, body: { ok: false, error: "CORP_ID_MISMATCH", message: "corpId does not match configured enterprise" } };
      }
    }
    const n: Normalised<InboundText> = channel === "dingtalk" ? normalizeDingTalkMessage(body) : normalizeWeComMessage(body);
    if (!n.ok) return badInput(n);
    const m = n.value;
    // Transport ids (Stream frame messageId) change on redelivery, so they only fill in for a missing native id.
    const requestId = pickRequestId(explicitRequestId, body?.requestId, m.nativeId, o.fallbackRequestId);
    if (!requestId) return missingRequestId;
    const inTech = cfg.dingtalkTechConversations?.includes(m.conversationId) ?? false;
    const inFinance = cfg.dingtalkFinanceConversations?.includes(m.conversationId) ?? false;
    const strict = channel === "dingtalk" && cfg.dingtalkStrictInbound && !o.trusted;
    if (strict && !inTech && !inFinance) {
      return { status: 403, body: { ok: false, error: "CONVERSATION_NOT_ALLOWED", message: "this conversation may not start tasks" } };
    }
    const isTech = channel === "dingtalk" && (inTech || (!strict && /^(\/tech\b|\[tech\]|#sre\b)/i.test(m.text)));
    const domain: Domain = isTech ? "tech" : "finance";
    const template = isTech ? "sre-guard" : "ap-reconciler";
    const taskId = deriveTaskId(isTech ? "sre" : "ap", requestId);
    return deliver(`im/${channel}/message`, {
      requestId,
      domain,
      taskId,
      source: channel,
      type: "im.message",
      payload: { sender: m.sender, text: m.text, conversationId: m.conversationId, msgId: m.msgId ?? requestId },
      create: { template, title: Array.from(m.text).slice(0, 30).join("") },
    });
  }

  /** Shared decision flow for DingTalk / WeCom card callbacks and the console. */
  async function decide(route: string, source: string, requestId: string, a: Omit<CardAction, "channel" | "nativeId">): Promise<Result> {
    const row = db.getApproval(a.outboxId);
    if (!row) return { status: 404, body: { ok: false, error: "OUTBOX_NOT_FOUND", outboxId: a.outboxId } };
    if (source === "console") {
      if (cfg.consoleCanApprove === false) return { status: 403, body: { ok: false, error: "CONSOLE_APPROVAL_DISABLED" } };
      // Named operators may approve only for domains whose console approver list names them (fail closed).
      const allow = cfg.consoleApprovers?.[row.domain];
      if (allow && !allow.includes(a.actor.replace(/^console:/, "")))
        return { status: 403, body: { ok: false, error: "APPROVER_FORBIDDEN", domain: row.domain, actor: a.actor } };
    } else {
      // IM callbacks fail closed: no allowlist for the domain means nobody may approve from IM.
      const allow = cfg.approvers?.[row.domain] ?? [];
      if (!allow.length) return { status: 403, body: { ok: false, error: "APPROVER_NOT_CONFIGURED", domain: row.domain } };
      if (a.actor === "unknown" || !allow.includes(a.actor)) {
        return { status: 403, body: { ok: false, error: "APPROVER_FORBIDDEN", domain: row.domain, actor: a.actor } };
      }
    }
    const decision = a.action === "approve" ? "APPROVED" : "REJECTED";
    // Check before replay/claim: a mismatched retry must not replace the original request's receipt.
    // Unknown decisions on pre-migration rows also fail closed; never guess an earlier action.
    if (row.forwardedRequestId === requestId && row.forwardedDecision !== decision)
      return { status: 409, body: { ok: false, error: "DECISION_MISMATCH", outboxId: row.outboxId } };
    return idempotent(route, requestId, async () => {
      const row = db.getApproval(a.outboxId)!;
      // A retry of a decision that already went to the host must reach it again even if the approval has
      // expired meanwhile: the host may have acted on it, and only the kernel (deduping on requestId) knows.
      const retryOfForwarded = row.forwardedRequestId === requestId;
      const expired = row.status === "EXPIRED" || (row.expiresAt != null && now() > row.expiresAt);
      if (!retryOfForwarded && expired) {
        db.expireApproval(row.outboxId, now());
        return { status: 410, body: { ok: false, error: "OUTBOX_EXPIRED", outboxId: row.outboxId } };
      }
      const payload: Record<string, unknown> = { outboxId: row.outboxId, decision, actor: a.actor };
      if (a.note != null && a.note !== "") payload.note = a.note;
      if (typeof a.resume === "boolean") payload.resume = a.resume;
      // Only a live PENDING approval may receive an execution proof; expired retries and already-decided
      // approvals get no new authority even if the host is compromised or behind on time.
      if (decision === "APPROVED" && !expired && row.status === "PENDING") {
        const rawSha = row.args && typeof row.args === "object" ? (row.args as Record<string, unknown>).candidateSha : undefined;
        const artifactHash = typeof rawSha === "string" && rawSha.length > 0 ? rawSha : undefined;
        payload.proof = approvalProof(
          cfg.approvalSecret,
          { domain: row.domain, taskId: row.taskId, outboxId: row.outboxId, tool: row.tool, args: row.args, ...(artifactHash ? { artifactHash } : {}) },
          { now: now(), ttlMs: proofTtlMs },
        );
      }

      if (row.status === "PENDING") db.markDecisionForwarded(row.outboxId, requestId, decision);
      const h = await postHostEvent(row.domain, row.taskId, { requestId, source, type: "outbox.decision", payload });
      if (h.status >= 500) return hostFailure(h);
      const hb = h.body && typeof h.body === "object" ? h.body : {};
      const body = { ...hb, ok: hb.ok ?? h.status < 300, duplicate: !!hb.duplicate, requestId, domain: row.domain, taskId: row.taskId, outboxId: row.outboxId, decision };
      if (hb.ok === false && hb.error === "OUTBOX_EXPIRED") {
        db.expireApproval(row.outboxId, now());
        return { status: 410, body };
      }
      if (hb.ok === false && hb.error === "MISSING_APPROVAL_PROOF" && expired) {
        db.expireApproval(row.outboxId, now());
        return { status: 409, body };
      }
      if (h.status >= 400) return { status: h.status, body };
      // e.g. OUTBOX_ALREADY_APPROVED: the kernel is authoritative, leave our row as is.
      if (hb.ok === false) return { status: 409, body };

      // The domain host is untrusted: refuse to persist if its receipt names another outbox or contradicts
      // the decision this gateway forwarded.
      if (hb.outboxId != null && hb.outboxId !== row.outboxId) {
        log(`[gateway] host returned mismatched outboxId for ${row.outboxId}: got ${String(hb.outboxId)}`);
        return { status: 502, body: { ...body, ok: false, error: "OUTBOX_MISMATCH", outboxId: row.outboxId, hostOutboxId: hb.outboxId } };
      }
      const receipt = hb.decisionStatus ?? hb.status;
      if ((receipt === "APPROVED" || receipt === "REJECTED") && receipt !== decision) {
        log(`[gateway] host returned conflicting decision for ${row.outboxId}: sent ${decision}, got ${receipt}`);
        return { status: 502, body: { ...body, ok: false, error: "DECISION_MISMATCH", decision, hostDecision: receipt } };
      }
      const card = renderDingTalkApprovalCard({ ...row, ...(row.machine ?? NO_MACHINE_FACTS), status: decision, decidedBy: a.actor, decisionNote: a.note ?? null });
      if (db.decideApproval(row.outboxId, { status: decision, by: a.actor, note: a.note ?? null, at: now(), card }, { evenIfExpired: retryOfForwarded })) {
        db.pushIm({ channel: "dingtalk", kind: "card_update", toUser: APPROVER_BY_DOMAIN[row.domain], payload: card, createdAt: now() });
        if (cfg.cardTransport) {
          // The decision already stands (the kernel has it); a failed card refresh is logged and kept on the row.
          await cfg.cardTransport.updateCard(card).then(
            () => db.setCardDelivery(row.outboxId, { error: null }),
            (e) => {
              log(`[gateway] dingtalk card update failed for ${row.outboxId}: ${errMsg(e)}`);
              db.setCardDelivery(row.outboxId, { error: `update: ${errMsg(e)}` });
            },
          );
        }
      }
      return { status: 200, body: { ...body, decision, approval: db.getApproval(row.outboxId) } };
    });
  }

  async function cardCallback(channel: Channel, body: any, headerRequestId: string | undefined, fallbackRequestId?: string | null): Promise<Result> {
    if (channel === "dingtalk" && cfg.dingtalkCorpId) {
      const corp = body?.corpId ?? body?.senderCorpId;
      const strictCorp = cfg.dingtalkCardCorpCheck === "strict";
      if ((strictCorp || corp != null) && corp !== cfg.dingtalkCorpId) {
        return { status: 403, body: { ok: false, error: "CORP_ID_MISMATCH", message: "corpId does not match configured enterprise" } };
      }
    }
    const n = channel === "dingtalk" ? normalizeDingTalkCardAction(body) : normalizeWeComCardAction(body);
    if (!n.ok) return badInput(n);
    const requestId = pickRequestId(headerRequestId, body?.requestId, n.value.nativeId, fallbackRequestId);
    if (!requestId) return missingRequestId;
    const { channel: _c, nativeId: _n, ...action } = n.value;
    return decide(`im/${channel}/card-callback`, channel, requestId, action);
  }

  // ------------------------------------------------------------------ app

  const app = new Hono();
  const send = (c: Context, r: Result) => c.json(r.body, r.status as any);
  const readJson = async (c: Context): Promise<any> => {
    const text = await c.req.text();
    if (!text.trim()) return {};
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const badJson: Result = { status: 400, body: { ok: false, error: "BAD_REQUEST", message: "body must be JSON" } };
  const bearer = (c: Context) => /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ?? ""; // a bare token is not a bearer token
  const hdrId = (c: Context) => c.req.header("x-request-id");

  app.get("/health", (c) => c.json({ ok: true, service: "gateway" }));

  // ---- external (raw-body HMAC verification, fail-closed 401) ----

  async function readSignedJson(c: Context, channel: "sentry" | Channel): Promise<{ ok: true; body: any } | { ok: false; res: Response }> {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const h = (name: string) => c.req.header(name);
    const tNow = now();
    const verdict =
      channel === "sentry"
        ? verifySentrySignature(cfg.externalSecrets?.sentry, raw, h, tNow, maxSkewMs)
        : channel === "dingtalk"
          ? verifyDingTalkSignature(cfg.externalSecrets?.dingtalk, raw, h, tNow, maxSkewMs)
          : verifyWeComSignature(cfg.externalSecrets?.wecom, raw, h, tNow, maxSkewMs);
    if (!verdict.ok) {
      return { ok: false, res: c.json({ ok: false, error: verdict.code, message: verdict.message }, 401) };
    }
    const text = raw.toString("utf8");
    if (!text.trim()) return { ok: true, body: {} };
    try {
      return { ok: true, body: JSON.parse(text) };
    } catch {
      return { ok: false, res: send(c, badJson) };
    }
  }

  app.post("/webhooks/sentry", async (c) => {
    const r = await readSignedJson(c, "sentry");
    return r.ok ? send(c, await ingestSentry(r.body, hdrId(c))) : r.res;
  });
  for (const ch of ["dingtalk", "wecom"] as const) {
    app.post(`/im/${ch}/message`, async (c) => {
      const r = await readSignedJson(c, ch);
      return r.ok ? send(c, await ingestImMessage(ch, r.body, hdrId(c))) : r.res;
    });
    app.post(`/im/${ch}/card-callback`, async (c) => {
      const r = await readSignedJson(c, ch);
      return r.ok ? send(c, await cardCallback(ch, r.body, hdrId(c))) : r.res;
    });
  }

  // ---- internal (hosts, timer-service) ----

  app.use("/internal/*", async (c, next) => {
    if (!tokenEquals(bearer(c), cfg.internalToken)) return c.json({ ok: false, error: "UNAUTHORIZED" }, 401);
    return next();
  });

  /**
   * Card facts come from the tool proxy's record of the sandbox job that produced `candidateSha` (files the
   * host saw change, checks it recorded), never from tool args the model wrote. Proxy unreachable -> throws,
   * so the push fails and the kernel retries.
   */
  async function machineFacts(domain: Domain, taskId: string, tool: string, args: unknown): Promise<{ facts: MachineFacts; giteeAutoApprovePr: boolean }> {
    const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const sha = a.candidateSha;
    if (typeof sha !== "string" || !sha) return { facts: NO_MACHINE_FACTS, giteeAutoApprovePr: false };
    // The tool name comes from the outbox row, never from the (untrusted) args (G4-M1).
    // Do not silently default a non-string base to "master" (G5-S3); for git_merge_pr pass ?prNumber= so the proxy
    // computes a simulated-merge preview against the PR's live base branch (G5-M1).
    const badBaseArg = tool === "git_create_pr" && a.base !== undefined && a.base !== null && typeof a.base !== "string";
    const targetBase = tool === "git_create_pr" && !badBaseArg ? (typeof a.base === "string" && a.base ? a.base : "master") : null;
    const rawPr = tool === "git_merge_pr" ? a.pr_number : undefined;
    const validPrNum =
      typeof rawPr === "number"
        ? Number.isSafeInteger(rawPr) && rawPr > 0
          ? rawPr
          : null
        : typeof rawPr === "string" && /^[1-9]\d*$/.test(rawPr) && Number.isSafeInteger(Number(rawPr))
          ? Number(rawPr)
          : null;
    const q = targetBase ? `?base=${encodeURIComponent(targetBase)}` : validPrNum !== null ? `?prNumber=${validPrNum}` : "";
    const lookupTimeoutMs = q ? Math.max(requestTimeoutMs, 45_000) : requestTimeoutMs;
    const r = await callJson(
      `${trim(cfg.proxyUrls[domain])}/v1/_sandbox/${encodeURIComponent(taskId)}/${encodeURIComponent(sha)}${q}`,
      { headers: { authorization: `Bearer ${cfg.adminToken}` } },
      lookupTimeoutMs,
    );
    if (r.status === 404) {
      return {
        facts: { ...NO_MACHINE_FACTS, artifactHash: sha, checksSummary: "⚠ 代理没有该 SHA 的沙箱检查记录，产物未经机器验证" },
        giteeAutoApprovePr: Boolean(r.body?.giteeAutoApprovePr),
      };
    }
    if (r.status !== 200) throw new Error(`tool-proxy sandbox lookup ${r.status}`);
    const checks = r.body?.checks;
    const baseBranch = typeof r.body?.baseBranch === "string" ? r.body.baseBranch : null;
    const preview = r.body?.mergePreview;
    const previewPaths = Array.isArray(preview?.paths) ? preview.paths.map(String) : null;
    const previewBase = typeof preview?.base === "string" && preview.base && !preview.base.startsWith("#") ? preview.base : targetBase;
    const notes: string[] = [];
    if (badBaseArg) notes.push("⚠ PR 参数 base 不是合法字符串，代理将拒绝执行");
    if (previewBase && baseBranch && baseBranch !== previewBase) {
      notes.push(`⚠ 沙箱基线分支 ${baseBranch} 与 PR 目标分支 ${previewBase} 不同，代理将拒绝${tool === "git_merge_pr" ? "合并" : "推送"}`);
    }
    if (preview?.error) {
      const targetLabel = previewBase ?? (validPrNum !== null ? `PR #${validPrNum}` : "目标分支");
      notes.push(`⚠ 代理核验合并到 ${targetLabel} 未通过：${String(preview.error.message ?? preview.error.code).slice(0, 200)}`);
    }
    const baseNote = notes.map((n) => `；${n}`).join("");
    return {
      facts: {
        artifactHash: sha,
        // Prefer the simulated merge into the current target tip (renames followed) over the sandbox's own diff.
        affectedPaths: previewPaths ?? (Array.isArray(r.body?.changedFiles) ? r.body.changedFiles.map(String) : null),
        checksSummary: checks ? `${String(checks.summary ?? "")}（${Number(checks.rounds)} 轮，proxy 记录）${baseNote}` : baseNote ? baseNote.slice(1) : null,
        rollbackHint: typeof r.body?.baseSha === "string"
          ? `git revert 该合并提交，或回到基线 ${baseBranch ? `${baseBranch}@` : ""}${r.body.baseSha.slice(0, 12)}`
          : null,
      },
      giteeAutoApprovePr: Boolean(r.body?.giteeAutoApprovePr),
    };
  }

  /** One live delivery per outbox at a time: a concurrent push waits for it instead of delivering twice. */
  const delivering = new Map<string, Promise<{ ok: true; ref: string } | { ok: false; error: string; skipped?: boolean }>>();
  function deliverOnce(outboxId: string, card: unknown, target: string | undefined, fallbackRef: string) {
    let p = delivering.get(outboxId);
    if (!p) {
      p = (async () => {
        try {
          // Re-read: a stale caller (re-push loop, retried push) must not post a card that was decided or sent.
          const cur = db.getApproval(outboxId);
          if (!cur || cur.status !== "PENDING" || (cur.expiresAt != null && now() > cur.expiresAt)) return { ok: false as const, error: "not pending", skipped: true };
          if (cur.cardRef) return { ok: true as const, ref: cur.cardRef };
          if (!target) throw new Error("no approval conversation configured for this domain");
          const delivered = await cfg.cardTransport!.deliverCard(card, target);
          const ref = delivered?.cardRef || fallbackRef;
          db.setCardDelivery(outboxId, { ref, error: null });
          // Decided while the card was on its way: bring the delivered card up to date.
          const after = db.getApproval(outboxId);
          if (after && after.status !== "PENDING" && after.card)
            await cfg.cardTransport!.updateCard(after.card).catch((e) => db.setCardDelivery(outboxId, { error: `update: ${errMsg(e)}` }));
          return { ok: true as const, ref };
        } catch (e) {
          log(`[gateway] dingtalk card delivery failed for ${outboxId}: ${errMsg(e)}`);
          db.setCardDelivery(outboxId, { error: `deliver: ${errMsg(e)}` });
          return { ok: false as const, error: errMsg(e) };
        } finally {
          delivering.delete(outboxId);
        }
      })();
      delivering.set(outboxId, p);
    }
    return p;
  }

  /**
   * Re-push cards that never reached DingTalk (transport down, wrong template/group fixed by a restart). The task
   * itself sleeps until a decision, so without this a failed first delivery would need a manual resume.
   */
  async function redeliverPendingCards(): Promise<{ delivered: number; failed: number }> {
    if (redelivering) return redelivering; // single flight: a slow round is joined, never doubled
    redelivering = (async () => {
      let delivered = 0;
      let failed = 0;
      if (!cfg.cardTransport) return { delivered, failed };
      for (const { outboxId } of db.listApprovals("PENDING")) {
        const row = db.getApproval(outboxId); // fresh: earlier deliveries in this round take time
        if (!row || row.status !== "PENDING" || row.cardRef || (row.expiresAt != null && now() > row.expiresAt)) continue;
        const b = redeliverBackoff.get(outboxId);
        if (b && now() < b.nextAt) continue;
        const d = await deliverOnce(outboxId, row.card, cfg.approvalTargets?.[row.domain as Domain], `card-${outboxId}`);
        if (d.ok) {
          delivered++;
          redeliverBackoff.delete(outboxId);
        } else if (!("skipped" in d && d.skipped)) {
          failed++;
          const n = (b?.failures ?? 0) + 1; // 1, 2, 4 ... 30 min between attempts for a card that keeps failing
          redeliverBackoff.set(outboxId, { failures: n, nextAt: now() + Math.min(30 * 60_000, 60_000 * 2 ** (n - 1)) });
        }
      }
      return { delivered, failed };
    })().finally(() => (redelivering = null));
    return redelivering;
  }
  let redelivering: Promise<{ delivered: number; failed: number }> | null = null;
  const redeliverBackoff = new Map<string, { failures: number; nextAt: number }>();

  app.post("/internal/approvals", async (c) => {
    const b = await readJson(c);
    if (b === undefined) return send(c, badJson);
    const ob = b.outbox as OutboxRow | undefined;
    if (!isDomain(b.domain) || !b.taskId || !ob?.id || !ob.tool)
      return c.json({ ok: false, error: "BAD_REQUEST", message: "domain (tech|finance), taskId, outbox.id and outbox.tool required" }, 400);
    const t = now();
    const expiresAt = typeof ob.expiresAt === "number" ? ob.expiresAt : t + approvalTtlMs;
    let machine: MachineFacts = NO_MACHINE_FACTS;
    let autoApproveNotice = Boolean(cfg.giteeAutoApprovePr);
    if (!db.getApproval(ob.id)) {
      try {
        const looked = await machineFacts(b.domain, b.taskId, ob.tool, ob.args);
        machine = looked.facts;
        autoApproveNotice = autoApproveNotice || looked.giteeAutoApprovePr;
      } catch (e) {
        log(`[gateway] machine facts for ${ob.id} unavailable: ${errMsg(e)}`);
        return c.json({ ok: false, error: "PROXY_UNAVAILABLE", message: errMsg(e) }, 502);
      }
    }
    const rawSummary = ob.summary ?? "";
    const summary =
      b.domain === "tech" && ob.tool === "git_merge_pr" && autoApproveNotice
        ? `${rawSummary ? `${rawSummary}；` : ""}⚠ 已开启 GITEE_AUTO_APPROVE_PR：同意合并将同时用机器人管理员权限代过 Gitee 审查与测试门禁`
        : rawSummary;
    const card = renderDingTalkApprovalCard({
      outboxId: ob.id,
      domain: b.domain,
      taskId: b.taskId,
      tool: ob.tool,
      args: ob.args,
      summary,
      expiresAt,
      ...machine,
    });
    const inserted = db.insertApproval({ outboxId: ob.id, domain: b.domain, taskId: b.taskId, tool: ob.tool, args: ob.args, summary, card, createdAt: t, expiresAt, machine });
    if (inserted) db.pushIm({ channel: "dingtalk", kind: "approval_card", toUser: APPROVER_BY_DOMAIN[b.domain as Domain], payload: card, createdAt: t });
    const row = db.getApproval(ob.id)!;
    let cardRef = row.cardRef ?? `card-${ob.id}`;
    // Live delivery: until the card has reached DingTalk, every push (the kernel retries on non-2xx) tries again.
    if (cfg.cardTransport && !row.cardRef && row.status === "PENDING") {
      const d = await deliverOnce(ob.id, row.card, cfg.approvalTargets?.[b.domain as Domain], cardRef);
      if (!d.ok) return c.json({ ok: false, error: "CARD_DELIVERY_FAILED", message: d.error }, 502);
      cardRef = d.ref;
    }
    return c.json({ ok: true, cardRef, duplicate: !inserted });
  });

  app.post("/internal/events", async (c) => {
    const b = await readJson(c);
    if (b === undefined) return send(c, badJson);
    const requestId = pickRequestId(hdrId(c), b.requestId);
    if (!requestId) return send(c, missingRequestId);
    if (!isDomain(b.domain) || !b.taskId || !b.type) return c.json({ ok: false, error: "BAD_REQUEST", message: "domain (tech|finance), taskId and type required" }, 400);
    return send(c, await deliver("internal/events", { requestId, domain: b.domain, taskId: String(b.taskId), source: b.source ?? "timer", type: String(b.type), payload: b.payload }));
  });

  // ---- console API ----

  app.use(
    "/api/*",
    cors({
      origin: cfg.consoleOrigins?.length ? cfg.consoleOrigins : "*",
      allowHeaders: ["Authorization", "Content-Type", "X-Request-Id"],
      allowMethods: ["GET", "POST", "OPTIONS"],
      maxAge: 600,
    }),
  );
  /** Who is calling the console API: a named operator, "console" for the shared dev token, or null. */
  const operatorOf = (c: Context): string | null => {
    const tok = bearer(c);
    if (!tok) return null;
    const named = lookupToken(cfg.consoleUsers, tok);
    if (named) return named;
    return tokenEquals(tok, cfg.consoleToken) ? "console" : null;
  };
  const DEMO_ROUTE = /^\/api\/(demo\/|clock\/|tasks\/[^/]+\/[^/]+\/vendor-reply$)/;
  app.use("/api/*", async (c, next) => {
    if (!operatorOf(c)) return c.json({ ok: false, error: "UNAUTHORIZED" }, 401);
    if (cfg.consoleDemo === false && c.req.method !== "OPTIONS" && DEMO_ROUTE.test(c.req.path))
      return c.json({ ok: false, error: "DEMO_DISABLED", message: "demo/simulation endpoints are disabled in this deployment" }, 403);
    return next();
  });
  app.get("/api/session", (c) => c.json({ ok: true, operator: operatorOf(c) }));

  /** Proxy a GET/POST to a sibling service; network failure -> 502. */
  async function proxy(url: string, init: RequestInit): Promise<Result> {
    try {
      return await callJson(url, init);
    } catch (e) {
      return { status: 502, body: { ok: false, error: "UPSTREAM_UNREACHABLE", message: String((e as Error)?.message ?? e) } };
    }
  }

  app.get("/api/overview", async (c) => {
    const hostErrors: Partial<Record<Domain, string>> = {};
    const perHost = await Promise.all(
      DOMAINS.map(async (d) => {
        try {
          const r = await callJson(`${trim(cfg.hosts[d].url)}/tasks`, { headers: internalHeaders });
          if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
          return ((r.body?.tasks ?? []) as any[]).map((t) => ({ ...t, domain: t.domain ?? d }));
        } catch (e) {
          hostErrors[d] = String((e as Error)?.message ?? e);
          return [];
        }
      }),
    );
    const tasks = perHost.flat().sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    let clock: { now: number; offsetMs: number } | null = null;
    try {
      const r = await callJson(`${trim(cfg.timerUrl)}/clock`, { headers: internalHeaders });
      if (r.status < 400 && typeof r.body?.now === "number") clock = { now: r.body.now, offsetMs: r.body.offsetMs ?? 0 };
    } catch {
      /* timer down: clock stays null */
    }
    return c.json({ tasks, approvals: { pending: db.countApprovals("PENDING") }, clock, hostErrors });
  });

  app.get("/api/tasks/:domain/:taskId", async (c) => {
    const d = c.req.param("domain");
    if (!isDomain(d)) return c.json({ ok: false, error: "UNKNOWN_DOMAIN" }, 404);
    return send(c, await proxy(`${trim(cfg.hosts[d].url)}/tasks/${encodeURIComponent(c.req.param("taskId"))}`, { headers: internalHeaders }));
  });

  app.get("/api/tasks/:domain/:taskId/evidence", async (c) => {
    const d = c.req.param("domain");
    if (!isDomain(d)) return c.json({ ok: false, error: "UNKNOWN_DOMAIN" }, 404);
    const taskId = c.req.param("taskId");
    const snapRes = await proxy(`${trim(cfg.hosts[d].url)}/tasks/${encodeURIComponent(taskId)}`, { headers: internalHeaders });
    if (snapRes.status >= 400) return send(c, snapRes);
    const worldRes = await proxy(`${trim(cfg.proxyUrls[d])}/v1/_world?taskId=${encodeURIComponent(taskId)}`, { headers: { authorization: `Bearer ${cfg.adminToken}` } });
    // An evidence bundle without the external-effects ledger would read as "nothing happened": refuse instead.
    if (worldRes.status >= 300 || !Array.isArray(worldRes.body?.effects)) {
      return c.json({ ok: false, error: "WORLD_UNAVAILABLE", message: "tool-proxy effects ledger unavailable; evidence would be incomplete", proxyStatus: worldRes.status }, 502);
    }
    const worldEffects = worldRes.body.effects.filter((e: any) => typeof e.idem_key === "string" && e.idem_key.startsWith(`${taskId}:`));
    const approvals = db.listTaskApprovals(d, taskId);
    const snap = snapRes.body ?? {};
    return c.json({
      taskId,
      domain: d,
      exportedAt: now(),
      auditIntact: !!snap.auditIntact,
      task: snap.task ?? null,
      approvals,
      business: snap.business ?? {},
      memory: snap.memory ?? {},
      worldEffects,
      audit: snap.audit ?? [],
    });
  });

  app.get("/api/approvals", (c) => {
    const s = (c.req.query("status") ?? "PENDING").toUpperCase();
    return c.json(db.listApprovals(s === "ALL" ? undefined : s));
  });

  app.post("/api/approvals/:outboxId/decision", async (c) => {
    const b = await readJson(c);
    if (b === undefined) return send(c, badJson);
    if (b.action !== "approve" && b.action !== "reject") return c.json({ ok: false, error: "BAD_REQUEST", message: 'action must be "approve" or "reject"' }, 400);
    if (b.resume !== undefined && typeof b.resume !== "boolean") return c.json({ ok: false, error: "BAD_REQUEST", message: "resume must be boolean" }, 400);
    const requestId = pickRequestId(hdrId(c), b.requestId) ?? randomUUID();
    return send(
      c,
      await decide("api/approvals/decision", "console", requestId, {
        outboxId: c.req.param("outboxId"),
        action: b.action,
        // The actor is the signed-in operator (or "console" for the dev token), never a value from the body.
        actor: operatorOf(c) === "console" ? "console" : `console:${operatorOf(c)}`,
        ...(typeof b.note === "string" ? { note: b.note } : {}),
        ...(typeof b.resume === "boolean" ? { resume: b.resume } : {}),
      }),
    );
  });

  /** Console-originated event to an existing task (no `create`). */
  function consoleEvent(route: string, type: string, build: (b: any, d: Domain, operator: string) => Result | { payload: unknown }) {
    app.post(`/api/tasks/:domain/:taskId/${route}`, async (c) => {
      const d = c.req.param("domain");
      if (!isDomain(d)) return c.json({ ok: false, error: "UNKNOWN_DOMAIN" }, 404);
      const b = await readJson(c);
      if (b === undefined) return send(c, badJson);
      const built = build(b, d, operatorOf(c)!);
      if ("status" in built) return send(c, built);
      const requestId = pickRequestId(hdrId(c), b.requestId) ?? randomUUID();
      return send(c, await deliver(`api/${route}`, { requestId, domain: d, taskId: c.req.param("taskId"), source: "console", type, payload: built.payload }));
    });
  }
  const bad = (message: string): Result => ({ status: 400, body: { ok: false, error: "BAD_REQUEST", message } });
  // The actor is the authenticated operator, never a name from the request body.
  consoleEvent("memory", "memory.set", (b, _d, operator) => {
    if (typeof b.key !== "string" || !b.key) return bad("key required");
    if (b.value === undefined) return bad("value required");
    if (b.ns !== undefined && b.ns !== "memory" && b.ns !== "business") return bad('ns must be "memory" or "business"');
    return { payload: { key: b.key, value: b.value, actor: operator, ...(b.ns ? { ns: b.ns } : {}) } };
  });
  consoleEvent("resume", "console.resume", (b, _d, operator) => ({ payload: { actor: operator, ...(typeof b.note === "string" && b.note ? { note: b.note } : {}) } }));
  consoleEvent("vendor-reply", "vendor.reply", (b, d) => {
    if (d !== "finance") return bad("vendor-reply is finance only");
    if (typeof b.text !== "string" || !b.text.trim()) return bad("text required");
    return { payload: { from: typeof b.from === "string" && b.from ? b.from : "vendor", text: b.text } };
  });

  app.get("/api/im-messages", (c) => c.json(db.listIm()));
  app.get("/api/inbox", (c) => c.json(db.listInbox(c.req.query("status")?.toUpperCase() || undefined)));
  /** Replay a DEAD inbox item (after fixing what made it fail). */
  app.post("/api/inbox/:id/retry", (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || !db.retryInboxNow(id, now())) return c.json({ ok: false, error: "NOT_FOUND" }, 404);
    log(`[gateway] inbox item ${id} replayed by ${operatorOf(c)}`);
    return c.json({ ok: true, id });
  });

  app.get("/api/timers", (c) => {
    const taskId = c.req.query("taskId");
    const q = taskId ? `?taskId=${encodeURIComponent(taskId)}` : "";
    return proxy(`${trim(cfg.timerUrl)}/timers${q}`, { headers: internalHeaders }).then((r) => send(c, r));
  });
  app.post("/api/clock/advance", async (c) => {
    const b = await readJson(c);
    if (b === undefined) return send(c, badJson);
    if (!(Number(b.hours) > 0)) return send(c, bad("hours must be > 0"));
    return send(c, await proxy(`${trim(cfg.timerUrl)}/admin/advance`, { method: "POST", headers: internalHeaders, body: JSON.stringify({ hours: Number(b.hours) }) }));
  });
  app.post("/api/clock/reset", async (c) =>
    send(c, await proxy(`${trim(cfg.timerUrl)}/admin/clock/reset`, { method: "POST", headers: internalHeaders, body: "{}" })),
  );

  app.get("/api/world/:domain", async (c) => {
    const d = c.req.param("domain");
    if (!isDomain(d)) return c.json({ ok: false, error: "UNKNOWN_DOMAIN" }, 404);
    return send(c, await proxy(`${trim(cfg.proxyUrls[d])}/v1/_world`, { headers: { authorization: `Bearer ${cfg.adminToken}` } }));
  });

  // ---- demo triggers: same code path as the external endpoints ----

  app.post("/api/demo/sentry", async (c) => {
    const b = await readJson(c);
    if (b === undefined) return send(c, badJson);
    const requestId = pickRequestId(hdrId(c), b.requestId) ?? randomUUID();
    return send(c, await ingestSentry(demoSentryPayload(), requestId));
  });
  app.post("/api/demo/finance", async (c) => {
    const b = await readJson(c);
    if (b === undefined) return send(c, badJson);
    const requestId = pickRequestId(hdrId(c), b.requestId) ?? randomUUID();
    const text = typeof b.text === "string" && b.text.trim() ? b.text : DEMO_FINANCE_TEXT;
    return send(c, await ingestImMessage("dingtalk", demoDingTalkMessage(text), requestId, { trusted: true }));
  });

  /** Stream entry points: the frame's messageId is only a fallback request id (it changes on redelivery). */
  const handleDingTalkStreamMessage = async (body: any, frameMessageId?: string | null) =>
    ingestImMessage("dingtalk", body, null, { fallbackRequestId: frameMessageId });
  const handleDingTalkStreamCard = async (body: any, frameMessageId?: string | null) =>
    cardCallback("dingtalk", body, undefined, frameMessageId);

  return { app, handleDingTalkStreamMessage, handleDingTalkStreamCard, redeliverPendingCards };
}
