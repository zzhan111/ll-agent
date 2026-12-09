import { canonicalJson } from "@ll/durable-kernel";
import { cardActorOf } from "./adapters.js";
import type { GatewayDb, InboxItem } from "./db.js";

export type InboxKind = "dingtalk.bot" | "dingtalk.card";
type Handle = (kind: InboxKind, payload: any, frameId: string | null) => Promise<{ status: number; body: any }>;

const s = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : undefined);

/**
 * Business id a redelivered frame shares with the original; the transport frame id only as a last resort.
 * Card callbacks without a callbackId key on (card, operator, clicked content) using the same field variants the
 * card normaliser accepts (outTrackId/out_track_id, userId/staffId/..., string or object content).
 */
export function inboxKey(kind: InboxKind, payload: any, frameId: string | null): string | null {
  let id: string | undefined;
  if (kind === "dingtalk.bot") id = s(payload?.msgId);
  else {
    id = s(payload?.callbackId);
    const card = s(payload?.outTrackId) ?? s(payload?.out_track_id);
    const actor = cardActorOf(payload);
    if (!id && card && actor) {
      const c = payload?.content;
      id = `${card}|${actor}|${typeof c === "string" ? c : c == null ? "" : canonicalJson(c)}`;
    }
  }
  const v = id ?? s(frameId);
  return v ? `${kind}:${v}` : null;
}

/**
 * Items in one lane are delivered one at a time, lanes run in parallel: bot messages per conversation (keeps a
 * chat's messages in order), card callbacks each on their own. A long agent run in one group therefore never
 * holds up approvals or the other domain.
 */
export function laneOf(it: Pick<InboxItem, "kind" | "payload" | "id">): string {
  if (it.kind === "dingtalk.bot") return `bot:${s(it.payload?.conversationId) ?? s(it.payload?.openConversationId) ?? "?"}`;
  return `card:${it.id}`;
}

const inProgress = (r: { status: number; body: any }) => r.body?.error === "REQUEST_IN_PROGRESS";
/** Outcomes that are worth retrying: the host/proxy is down, or a concurrent attempt has not finished yet. */
const retryable = (r: { status: number; body: any }) => r.status >= 500 || r.status === 429 || inProgress(r);

/**
 * Durable delivery for DingTalk Stream frames. `accept` stores the frame (once per business id) and is the
 * only thing the Stream ACK waits for, so a slow agent run never makes DingTalk redeliver, and nothing is lost:
 * the worker keeps retrying a stored frame with capped exponential backoff until the gateway gives a final
 * answer (2xx/4xx), or moves it to DEAD after `maxAttempts` (visible in GET /api/inbox?status=DEAD). A crash
 * between store and delivery is covered because PENDING rows survive restarts, and the gateway/host dedupe on
 * the business requestId.
 */
export function createInboxWorker(o: {
  db: GatewayDb;
  handle: Handle;
  clock?: () => number;
  log?: (m: string) => void;
  pollMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Backoff cap while the gateway answers REQUEST_IN_PROGRESS (another attempt is still running). */
  inProgressMaxDelayMs?: number;
  maxAttempts?: number;
  maxConcurrent?: number;
}) {
  const now = o.clock ?? Date.now;
  const log = o.log ?? ((m) => console.error(m));
  const base = o.baseDelayMs ?? 2_000;
  const max = o.maxDelayMs ?? 5 * 60_000;
  const busyMax = o.inProgressMaxDelayMs ?? 10_000;
  const maxAttempts = o.maxAttempts ?? 50;
  const maxConcurrent = o.maxConcurrent ?? 8;
  const inFlight = new Map<number, Promise<void>>();
  const busyLanes = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = true;
  let draining = 0;

  function accept(kind: InboxKind, payload: any, frameId: string | null): { stored: boolean; duplicate: boolean } {
    const key = inboxKey(kind, payload, frameId);
    if (!key) throw new Error("frame has neither a business id nor a frame id");
    const fresh = o.db.enqueueInbox({ kind, dedupeKey: key, payload, frameId, now: now() });
    if (!stopped) pump();
    return { stored: true, duplicate: !fresh };
  }

  async function deliver(it: InboxItem): Promise<void> {
    let r: { status: number; body: any } | null = null;
    let error = "";
    try {
      r = await o.handle(it.kind as InboxKind, it.payload, it.frameId ?? it.dedupeKey); // a stable id when the frame had none
    } catch (e) {
      error = String((e as Error)?.message ?? e).slice(0, 300);
    }
    if (r && !retryable(r)) {
      o.db.finishInbox(it.id, r.status, now());
      if (r.status >= 400) log(`[inbox] ${it.dedupeKey} answered ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      return;
    }
    const why = error || JSON.stringify(r?.body).slice(0, 300);
    if (it.attempts + 1 >= maxAttempts) {
      o.db.deadInbox(it.id, { status: r?.status ?? null, error: why, now: now() });
      log(`[inbox] ${it.dedupeKey} gave up after ${it.attempts + 1} attempts (${r?.status ?? error}); moved to DEAD`);
      return;
    }
    const delay = Math.min(r && inProgress(r) ? busyMax : max, base * 2 ** Math.min(it.attempts, 16));
    o.db.retryInbox(it.id, { status: r?.status ?? null, error: why, nextAt: now() + delay });
    log(`[inbox] ${it.dedupeKey} attempt ${it.attempts + 1} failed (${r?.status ?? error}); retry in ${delay}ms`);
  }

  /**
   * Start every due item whose lane is free, up to maxConcurrent. Pages through the due items, so a backlog in
   * one busy lane (a chatty group behind a long agent run) cannot hide card callbacks queued after it.
   */
  function pump() {
    if (inFlight.size >= maxConcurrent) return;
    for (let after = 0; inFlight.size < maxConcurrent; ) {
      const page = o.db.dueInbox(now(), 200, after);
      if (!page.length) break;
      after = page[page.length - 1]!.id;
      for (const it of page) {
        if (inFlight.size >= maxConcurrent) break;
        const lane = laneOf(it);
        if (inFlight.has(it.id) || busyLanes.has(lane)) continue;
        busyLanes.add(lane);
        const p = deliver(it)
          .catch((e) => log(`[inbox] ${it.dedupeKey} delivery crashed: ${(e as Error).message}`))
          .finally(() => {
            busyLanes.delete(lane);
            inFlight.delete(it.id);
            if (!stopped || draining) pump();
          });
        inFlight.set(it.id, p);
      }
    }
  }

  /** Deliver everything that is due now, and wait for it (tests, startup). */
  async function drain(): Promise<void> {
    draining++;
    try {
      for (;;) {
        pump();
        if (!inFlight.size) return;
        await Promise.all(inFlight.values());
      }
    } finally {
      draining--;
    }
  }

  function tick() {
    timer = setTimeout(() => {
      try {
        pump();
      } catch (e) {
        log(`[inbox] pump failed: ${(e as Error).message}`);
      }
      if (!stopped) tick();
    }, o.pollMs ?? 1_000);
  }

  return {
    accept,
    drain,
    start() {
      if (!stopped) return;
      stopped = false;
      pump();
      tick();
    },
    /** Stop picking up work and wait for deliveries in flight (call before closing the DB). */
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await Promise.all(inFlight.values());
    },
  };
}
