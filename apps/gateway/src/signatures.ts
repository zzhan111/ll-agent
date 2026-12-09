import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const DEFAULT_SIGNATURE_MAX_SKEW_MS = 5 * 60_000;

export type SignatureVerdict =
  | { ok: true }
  | {
      ok: false;
      code: "WEBHOOK_SECRET_NOT_CONFIGURED" | "MISSING_SIGNATURE" | "TIMESTAMP_EXPIRED" | "INVALID_SIGNATURE";
      message: string;
    };

function safeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

/** Constant-time bearer-token comparison (hashing first makes it independent of length). Empty never matches. */
export function tokenEquals(given: string, expected: string | undefined): boolean {
  return !!given && !!expected && timingSafeEqual(digest(given), digest(expected));
}

/**
 * Constant-time lookup of a bearer token in a token -> value table. Compares against every entry (no early exit)
 * and never touches the prototype chain, so "toString" / "constructor" / "__proto__" are just wrong tokens.
 */
export function lookupToken<T>(table: Iterable<[string, T]> | Record<string, T> | undefined, given: string): T | undefined {
  if (!table || !given) return undefined;
  const entries: Iterable<[string, T]> = Symbol.iterator in Object(table) ? (table as Iterable<[string, T]>) : Object.entries(table);
  const g = digest(given);
  let hit: T | undefined;
  for (const [tok, v] of entries) if (tok && timingSafeEqual(g, digest(tok)) && hit === undefined) hit = v;
  return hit;
}

function parseTimestampMs(raw: string, unit: "ms" | "sec_or_ms"): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) return null;
  if (unit === "ms") return n;
  return n < 1e12 ? n * 1000 : n;
}

function withinSkew(tsMs: number, nowMs: number, maxSkewMs: number): boolean {
  return Math.abs(nowMs - tsMs) <= maxSkewMs;
}

const toBuf = (rawBody: Buffer | string): Buffer =>
  typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;

// ---------------------------------------------------------------- Sentry

export function signSentryPayload(secret: string, rawBody: Buffer | string, timestampSec?: number): Record<string, string> {
  const sig = createHmac("sha256", secret).update(toBuf(rawBody)).digest("hex");
  return timestampSec !== undefined
    ? { "sentry-hook-signature": sig, "sentry-hook-timestamp": String(timestampSec) }
    : { "sentry-hook-signature": sig };
}

export function verifySentrySignature(
  secret: string | undefined,
  rawBody: Buffer,
  getHeader: (name: string) => string | undefined,
  nowMs: number,
  maxSkewMs = DEFAULT_SIGNATURE_MAX_SKEW_MS,
): SignatureVerdict {
  if (!secret) {
    return { ok: false, code: "WEBHOOK_SECRET_NOT_CONFIGURED", message: "sentry webhook secret is not configured" };
  }
  const sig = getHeader("sentry-hook-signature")?.trim();
  if (!sig) {
    return { ok: false, code: "MISSING_SIGNATURE", message: "sentry-hook-signature header required" };
  }
  const tsRaw = getHeader("sentry-hook-timestamp")?.trim();
  if (tsRaw) {
    const tsMs = parseTimestampMs(tsRaw, "sec_or_ms");
    if (tsMs === null || !withinSkew(tsMs, nowMs, maxSkewMs)) {
      return { ok: false, code: "TIMESTAMP_EXPIRED", message: "sentry webhook timestamp outside allowed window" };
    }
  }
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  if (!safeEqualStr(expected, sig.toLowerCase())) {
    return { ok: false, code: "INVALID_SIGNATURE", message: "invalid sentry webhook signature" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- DingTalk

export function signDingTalkPayload(secret: string, rawBody: Buffer | string, timestampMs: number): Record<string, string> {
  const sig = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${timestampMs}\n`), toBuf(rawBody)]))
    .digest("base64");
  return { "x-dingtalk-timestamp": String(timestampMs), "x-dingtalk-signature": sig };
}

export function verifyDingTalkSignature(
  secret: string | undefined,
  rawBody: Buffer,
  getHeader: (name: string) => string | undefined,
  nowMs: number,
  maxSkewMs = DEFAULT_SIGNATURE_MAX_SKEW_MS,
): SignatureVerdict {
  if (!secret) {
    return { ok: false, code: "WEBHOOK_SECRET_NOT_CONFIGURED", message: "dingtalk callback secret is not configured" };
  }
  const tsRaw = (getHeader("x-dingtalk-timestamp") ?? getHeader("timestamp"))?.trim();
  const sig = (getHeader("x-dingtalk-signature") ?? getHeader("sign"))?.trim();
  if (!tsRaw || !sig) {
    return { ok: false, code: "MISSING_SIGNATURE", message: "dingtalk timestamp and signature headers required" };
  }
  const tsMs = parseTimestampMs(tsRaw, "ms");
  if (tsMs === null || !withinSkew(tsMs, nowMs, maxSkewMs)) {
    return { ok: false, code: "TIMESTAMP_EXPIRED", message: "dingtalk timestamp outside allowed window" };
  }
  const expected = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${tsRaw}\n`), rawBody]))
    .digest("base64");
  if (!safeEqualStr(expected, sig)) {
    return { ok: false, code: "INVALID_SIGNATURE", message: "invalid dingtalk signature" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- WeCom

export function signWeComPayload(
  secret: string,
  rawBody: Buffer | string,
  timestampSec: number,
  nonce: string,
): Record<string, string> {
  const sig = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${timestampSec}\n${nonce}\n`), toBuf(rawBody)]))
    .digest("hex");
  return {
    "x-wecom-timestamp": String(timestampSec),
    "x-wecom-nonce": nonce,
    "x-wecom-signature": sig,
  };
}

export function verifyWeComSignature(
  secret: string | undefined,
  rawBody: Buffer,
  getHeader: (name: string) => string | undefined,
  nowMs: number,
  maxSkewMs = DEFAULT_SIGNATURE_MAX_SKEW_MS,
): SignatureVerdict {
  if (!secret) {
    return { ok: false, code: "WEBHOOK_SECRET_NOT_CONFIGURED", message: "wecom callback secret is not configured" };
  }
  const tsRaw = getHeader("x-wecom-timestamp")?.trim();
  const nonce = getHeader("x-wecom-nonce")?.trim();
  const sig = getHeader("x-wecom-signature")?.trim();
  if (!tsRaw || !nonce || !sig) {
    return { ok: false, code: "MISSING_SIGNATURE", message: "wecom timestamp, nonce and signature headers required" };
  }
  const tsMs = parseTimestampMs(tsRaw, "sec_or_ms");
  if (tsMs === null || !withinSkew(tsMs, nowMs, maxSkewMs)) {
    return { ok: false, code: "TIMESTAMP_EXPIRED", message: "wecom timestamp outside allowed window" };
  }
  const expected = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${tsRaw}\n${nonce}\n`), rawBody]))
    .digest("hex");
  if (!safeEqualStr(expected, sig.toLowerCase())) {
    return { ok: false, code: "INVALID_SIGNATURE", message: "invalid wecom signature" };
  }
  return { ok: true };
}
