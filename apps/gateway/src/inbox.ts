import type { GatewayDb } from "./db.js";

export type InboxKind = "dingtalk.bot" | "dingtalk.card";
type Handle = (kind: InboxKind, payload: any, frameId: string | null) => Promise<{ status: number; body: any }>;

/** Business id a redelivered frame shares with the original; the transport frame id only as a last resort. */
export function inboxKey(kind: InboxKind, payload: any, frameId: string | null): string | null {
  const id =
    kind === "dingtalk.bot"
      ? payload?.msgId
      : payload?.callbackId ?? (payload?.outTrackId && payload?.userId ? `${payload.outTrackId}|${payload.userId}|${payload.content ?? ""}` : null);
  const v = typeof id === "string" && id ? id : frameId;
  return v ? `${kind}:${v}` : null;
}

/** Outcomes that are worth retrying: the host/proxy is down, or a concurrent attempt has not finished yet. */
const retryable = (r: { status: number; body: any }) => r.status >= 500 || r.status === 429 || r.body?.error === "REQUEST_IN_PROGRESS";

/**
 * Durable delivery for DingTalk Stream frames. `accept` stores the frame (once per business id) and is the
 * only thing the Stream ACK waits for, so a slow agent run never makes DingTalk redeliver, and nothing is lost:
 * the worker keeps retrying a stored frame with capped exponential backoff until the gateway gives a final
 * answer (2xx/4xx). A crash between store and delivery is covered because PENDING rows survive restarts, and the
 * gateway/host dedupe on the business requestId.
 */
export function createInboxWorker(o: {
  db: GatewayDb;
  handle: Handle;
  clock?: () => number;
  log?: (m: string) => void;
  pollMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}) {
  const now = o.clock ?? Date.now;
  const log = o.log ?? ((m) => console.error(m));
  const base = o.baseDelayMs ?? 2_000;
  const max = o.maxDelayMs ?? 5 * 60_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let stopped = true;

  function accept(kind: InboxKind, payload: any, frameId: string | null): { stored: boolean; duplicate: boolean } {
    const key = inboxKey(kind, payload, frameId);
    if (!key) throw new Error("frame has neither a business id nor a frame id");
    const fresh = o.db.enqueueInbox({ kind, dedupeKey: key, payload, frameId, now: now() });
    if (!stopped) void drain();
    return { stored: true, duplicate: !fresh };
  }

  async function processOnce(): Promise<number> {
    const items = o.db.dueInbox(now());
    for (const it of items) {
      let r: { status: number; body: any } | null = null;
      let error = "";
      try {
        r = await o.handle(it.kind as InboxKind, it.payload, it.frameId);
      } catch (e) {
        error = String((e as Error)?.message ?? e).slice(0, 300);
      }
      if (r && !retryable(r)) {
        o.db.finishInbox(it.id, r.status, now());
        if (r.status >= 400) log(`[inbox] ${it.dedupeKey} answered ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      } else {
        const delay = Math.min(max, base * 2 ** Math.min(it.attempts, 16));
        o.db.retryInbox(it.id, { status: r?.status ?? null, error: error || JSON.stringify(r?.body).slice(0, 300), nextAt: now() + delay });
        log(`[inbox] ${it.dedupeKey} attempt ${it.attempts + 1} failed (${r?.status ?? error}); retry in ${delay}ms`);
      }
    }
    return items.length;
  }

  function drain(): Promise<void> {
    if (running) return running;
    running = (async () => {
      try {
        while ((await processOnce()) > 0 && !stopped) {
          /* keep going while there is due work */
        }
      } finally {
        running = null;
      }
    })();
    return running;
  }

  function tick() {
    timer = setTimeout(async () => {
      await drain().catch((e) => log(`[inbox] drain failed: ${(e as Error).message}`));
      if (!stopped) tick();
    }, o.pollMs ?? 1_000);
  }

  return {
    accept,
    /** Process due items once (tests, startup). */
    drain,
    start() {
      if (!stopped) return;
      stopped = false;
      void drain();
      tick();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
