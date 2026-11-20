import type { EffectRow, OutboxRow, Snapshot, TranscriptRow, WaitOn } from "../types";

export type TimelineItem =
  | { kind: "event"; key: string; at: number; row: TranscriptRow; wake: boolean }
  | { kind: "assistant"; key: string; at: number; row: TranscriptRow }
  | {
      kind: "tool";
      key: string;
      at: number;
      intent: TranscriptRow;
      result?: TranscriptRow;
      effect?: EffectRow;
      outbox?: OutboxRow;
    }
  | { kind: "interrupted"; key: string; at: number; row: TranscriptRow; effect?: EffectRow }
  | { kind: "decision"; key: string; at: number; outbox: OutboxRow; wake: boolean }
  | { kind: "resume"; key: string; at: number; row: TranscriptRow }
  | { kind: "memory"; key: string; at: number; row: TranscriptRow }
  | { kind: "system"; key: string; at: number; row: TranscriptRow }
  | { kind: "orphan_result"; key: string; at: number; row: TranscriptRow }
  | { kind: "sleep"; key: string; at: number; waitOn: WaitOn; current: boolean }
  | { kind: "running"; key: string; at: number }
  | { kind: "terminal"; key: string; at: number; status: "DONE" | "FAILED"; error: string | null };

/** Items that represent the agent doing work (a sleep marker is inserted after the last one before a wake). */
const ACTIVE = new Set<TimelineItem["kind"]>(["assistant", "tool", "interrupted", "orphan_result", "decision"]);

/**
 * Builds a single chronological, state-machine-style timeline from a kernel snapshot.
 *
 * - transcript drives the order (append-only, seq-ordered);
 * - tool_intent / tool_result / effect / outbox rows are folded into one "tool" card;
 * - outbox decisions (APPROVED leaves no transcript row) are inserted by decidedAt;
 * - sleep markers are derived: the kernel does not log sleeps, so a sleep is inferred before
 *   every wake-up (inbound event, resume, decision) and the current `task.waitOn` closes the list.
 */
export function buildTimeline(s: Snapshot): TimelineItem[] {
  const effects = new Map(s.effects.map((e) => [e.callId, e]));
  const outboxByCall = new Map(s.outbox.map((o) => [o.callId, o]));
  const results = new Map<string, TranscriptRow>();
  for (const r of s.transcript) if (r.kind === "tool_result" && r.callId) results.set(r.callId, r);

  // decisions sorted by time, each slotted before the first transcript row written at/after it
  const decisions = s.outbox
    .filter((o) => o.decidedAt && (o.decidedBy || o.status !== "PENDING"))
    .sort((a, b) => a.decidedAt! - b.decidedAt!);
  const intentSeqOf = (o: OutboxRow) => effects.get(o.callId)?.intentSeq ?? 0;

  const out: TimelineItem[] = [];
  let lastActive = -1;
  const pendingOutbox: string[] = [];
  let armedTimer = false;
  let lastDecisionRejected = false;

  const inferWait = (): WaitOn => {
    if (pendingOutbox.length) return { type: "outbox", ref: pendingOutbox[0] };
    if (lastDecisionRejected) return { type: "external", ref: "resume" };
    if (armedTimer) return { type: "timer" };
    return { type: "external" };
  };

  /** Insert a sleep marker right after the last active item (if not already there). Returns true if inserted. */
  const sleepBeforeWake = (waitOn: WaitOn = inferWait()): boolean => {
    if (lastActive < 0) return false;
    if (out.slice(lastActive + 1).some((i) => i.kind === "sleep")) return true;
    const prev = out[lastActive]!;
    out.splice(lastActive + 1, 0, { kind: "sleep", key: `sleep-${prev.key}`, at: prev.at, waitOn, current: false });
    return true;
  };
  const push = (item: TimelineItem) => {
    out.push(item);
    if (ACTIVE.has(item.kind)) lastActive = out.length - 1;
  };

  let di = 0;
  const flushDecisions = (before: TranscriptRow | null) => {
    while (di < decisions.length) {
      const o = decisions[di]!;
      if (before && !(o.decidedAt! <= before.createdAt && before.seq > intentSeqOf(o))) break;
      di++;
      const idx = pendingOutbox.indexOf(o.id);
      const wasWaiting = idx >= 0;
      // the sleep being ended was waiting on this approval: infer it before the row leaves the pending list
      const waitBefore = inferWait();
      if (wasWaiting) pendingOutbox.splice(idx, 1);
      const wake = wasWaiting && sleepBeforeWake(waitBefore);
      push({ kind: "decision", key: `dec-${o.id}`, at: o.decidedAt!, outbox: o, wake });
      lastDecisionRejected = o.status === "REJECTED";
    }
  };

  for (const row of s.transcript) {
    flushDecisions(row);
    const key = `t-${row.seq}`;
    const at = row.createdAt;
    switch (row.kind) {
      case "user": {
        const wake = sleepBeforeWake(inferWait());
        if (row.payload?.type === "timer.fired") armedTimer = false;
        push({ kind: "event", key, at, row, wake });
        lastDecisionRejected = false;
        break;
      }
      case "assistant":
        push({ kind: "assistant", key, at, row });
        lastDecisionRejected = false;
        break;
      case "tool_intent": {
        const effect = row.callId ? effects.get(row.callId) : undefined;
        const outbox = row.callId ? outboxByCall.get(row.callId) : undefined;
        const result = row.callId ? results.get(row.callId) : undefined;
        if (outbox) pendingOutbox.push(outbox.id);
        if (row.payload?.tool === "timer_set" || effect?.tool === "timer_set") armedTimer = true;
        push({ kind: "tool", key, at, intent: row, result, effect, outbox });
        break;
      }
      case "tool_result": {
        // folded into its tool card unless the intent is missing
        const hasIntent = s.transcript.some((r) => r.kind === "tool_intent" && r.callId === row.callId);
        if (!hasIntent) push({ kind: "orphan_result", key, at, row });
        break;
      }
      case "interrupted":
        push({ kind: "interrupted", key, at, row, effect: row.callId ? effects.get(row.callId) : undefined });
        break;
      case "system":
        if (row.payload?.event === "resume") {
          sleepBeforeWake();
          push({ kind: "resume", key, at, row });
          lastDecisionRejected = false;
        } else push({ kind: "system", key, at, row });
        break;
      case "memory_note":
        push({ kind: "memory", key, at, row });
        break;
    }
  }
  flushDecisions(null);

  // A rejection with `resume:false` does not wake the task: nothing but memory edits happens until a
  // manual resume (or the task is still parked). Detect that from what follows the decision.
  out.forEach((item, n) => {
    if (item.kind !== "decision" || item.outbox.status !== "REJECTED" || !item.wake) return;
    const next = out.slice(n + 1).find((i) => i.kind !== "memory" && i.kind !== "system");
    if (!next || next.kind === "resume" || next.kind === "sleep") item.wake = false;
  });

  const t = s.task;
  const tail = out.length ? out[out.length - 1]!.at : t.updatedAt;
  if (t.status === "SLEEPING") {
    const waitOn = t.waitOn ?? inferWait();
    // a sleep marker after the last active item that has not been "woken" yet is the current one
    const insertAt = lastActive + 1;
    const existing = out.findIndex((i, n) => n >= insertAt && i.kind === "sleep");
    if (existing >= 0) out.splice(existing, 1);
    // memory edits made while asleep stay after the marker
    out.splice(insertAt, 0, { kind: "sleep", key: "sleep-current", at: t.updatedAt, waitOn, current: true });
  } else if (t.status === "RUNNING") {
    out.push({ kind: "running", key: "running", at: tail });
  } else {
    out.push({ kind: "terminal", key: "terminal", at: t.updatedAt, status: t.status, error: t.lastError });
  }
  return out;
}
