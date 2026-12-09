import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

export const DEFAULT_APPROVAL_PROOF_TTL_MS = 5 * 60_000;

/** Deterministic JSON (sorted keys) so every process hashes the same bytes. */
export function canonicalJson(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export interface ProofInput {
  domain: string;
  taskId: string;
  outboxId: string;
  tool: string;
  args: unknown;
  /** Optional commit SHA / artifact digest bound to this approval. */
  artifactHash?: string;
}

export interface ApprovalProofOptions {
  expiresAt?: number;
  ttlMs?: number;
  now?: number;
}

const PROOF_V2_RE = /^v2\.(\d+)\.([0-9a-f]{64})$/;

/** Extract expiration timestamp (ms) from a v2 approval proof, or null if malformed. */
export function parseApprovalProofExpiry(proof: string | undefined | null): number | null {
  if (!proof) return null;
  const m = PROOF_V2_RE.exec(proof);
  if (!m) return null;
  const expiresAt = Number(m[1]);
  return Number.isSafeInteger(expiresAt) ? expiresAt : null;
}

/**
 * Minted by the Gateway when a human approves; verified by the Tool Proxy.
 * The agent host never holds `secret`, so it cannot forge an approval.
 * Binds the approval to one exact (domain, task, outbox, tool, args, artifactHash, expiresAt).
 */
export function approvalProof(secret: string, i: ProofInput, opts: ApprovalProofOptions = {}): string {
  const now = opts.now ?? Date.now();
  const ttlMs = opts.ttlMs ?? DEFAULT_APPROVAL_PROOF_TTL_MS;
  const expiresAt = opts.expiresAt ?? now + ttlMs;
  const argsHash = createHash("sha256").update(canonicalJson(i.args)).digest("hex");
  const mac = createHmac("sha256", secret)
    .update(["v2", i.domain, i.taskId, i.outboxId, i.tool, argsHash, i.artifactHash ?? "", String(expiresAt)].join("\n"))
    .digest("hex");
  return `v2.${expiresAt}.${mac}`;
}

export function verifyApprovalProof(
  secret: string,
  proof: string | undefined | null,
  i: ProofInput,
  opts: { now?: number } = {},
): boolean {
  if (!proof) return false;
  const expiresAt = parseApprovalProofExpiry(proof);
  if (expiresAt === null) return false;
  const now = opts.now ?? Date.now();
  if (expiresAt <= now) return false;
  const want = Buffer.from(approvalProof(secret, i, { expiresAt }));
  const got = Buffer.from(proof);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Derive a domain-bound host token via HKDF-SHA256 (`llht_<domain>_<hex>`). */
export function deriveDomainHostToken(masterSecret: string, domain: "tech" | "finance"): string {
  if (!masterSecret) throw new Error("masterSecret is required to derive host token");
  const key = Buffer.from(hkdfSync("sha256", masterSecret, "ll-agent:host-token:v1", domain, 32)).toString("hex");
  return `llht_${domain}_${key}`;
}
