import { createHash, createHmac, timingSafeEqual } from "node:crypto";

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
}

/**
 * Minted by the Gateway when a human approves; verified by the Tool Proxy.
 * The agent host never holds `secret`, so it cannot forge an approval.
 * Binds the approval to one exact (domain, task, outbox, tool, args).
 */
export function approvalProof(secret: string, i: ProofInput): string {
  const argsHash = createHash("sha256").update(canonicalJson(i.args)).digest("hex");
  return createHmac("sha256", secret)
    .update([i.domain, i.taskId, i.outboxId, i.tool, argsHash].join("\n"))
    .digest("hex");
}

export function verifyApprovalProof(secret: string, proof: string | undefined | null, i: ProofInput): boolean {
  if (!proof) return false;
  const want = Buffer.from(approvalProof(secret, i));
  const got = Buffer.from(proof);
  return want.length === got.length && timingSafeEqual(want, got);
}
