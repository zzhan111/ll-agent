import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { canonicalJson, parseApprovalProofExpiry, verifyApprovalProof } from "@ll/durable-kernel";
import { FINANCE_FORBIDDEN_TAGS, TOOLS_BY_DOMAIN, type Domain, type ProxyTool, type TimerClient } from "./tools.js";
import type { DingTalkOutboundSender } from "./dingtalk-outbound.js";
import type { FinanceLedger } from "./finance-ledger.js";
import type { GiteeAdapter } from "./gitee.js";
import type { SandboxRunner } from "./sandbox.js";
import { ToolError, Vault } from "./vault.js";
import { ProxyDb } from "./world.js";

export interface Caller {
  name: string;
  /** Optional per-caller allowlist (RBAC). Omit = every tool of this proxy's domain. */
  allow?: string[];
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
/** Constant-time token comparison; empty never matches. */
const tokenEquals = (given: string, expected: string | undefined) =>
  !!given && !!expected && timingSafeEqual(digest(given), digest(expected));
/**
 * Constant-time caller lookup over own entries only: "toString", "constructor" or "__proto__" are just wrong
 * tokens, never Object.prototype members.
 */
function findCaller(callers: Record<string, Caller>, token: string): Caller | undefined {
  let hit: Caller | undefined;
  for (const [tok, caller] of Object.entries(callers)) if (tokenEquals(token, tok) && !hit) hit = caller;
  return hit;
}

export interface ProxyConfig {
  domain: Domain;
  db: ProxyDb;
  vault?: Vault;
  /** bearer token -> caller */
  callers: Record<string, Caller>;
  /** Shared with the Gateway only. The agent host never has it. */
  approvalSecret: string;
  adminToken?: string;
  timers?: TimerClient;
  clock?: () => number;
  /** An IN_FLIGHT record older than this is treated as a dead attempt and re-executed. */
  inflightTimeoutMs?: number;
  /** Whether live Gitee merge auto-approves review/test gates (surfaced to gateway approval cards). */
  giteeAutoApprovePr?: boolean;
  /** Optional custom Basic auth username (GITEE_GIT_USERNAME) so T9 leak guard also catches base64(user:token). */
  gitUsername?: string;
  extraTools?: ProxyTool[];
  sandbox?: SandboxRunner;
  gitee?: GiteeAdapter;
  financeLedger?: FinanceLedger;
  dingtalkSender?: DingTalkOutboundSender;
}

const sha = (v: unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex");

/**
 * Generic T9 backstop for Authorization headers not derived from the vault. Only applied to error responses, which
 * echo upstream requests; normal results (PR titles, file contents, docs) rely on exact vault matching so prose such
 * as "Fix Authorization: Bearer oauth2_middleware" is never blocked (G4-M2). Covers plain, JSON and any depth of
 * escaped JSON, and any token of 8+ characters (letters-only Basic, `pat:...` tokens included).
 */
const AUTH_HEADER_RE = /\bAuthorization(?:\\*["'])?\s*:\s*(?:\\*["'])?(?:Basic|Bearer)\s+(?!\[redacted\])([A-Za-z0-9+/_.=~:-]+)/gi;
export function hasAuthorizationCredential(text: string): boolean {
  for (const m of text.matchAll(AUTH_HEADER_RE)) if (m[1]!.length >= 8) return true;
  return false;
}

export function createProxyApp(cfg: ProxyConfig) {
  const now = cfg.clock ?? Date.now;
  const vault = cfg.vault ?? Vault.mock(cfg.domain);
  const inflightTimeout = cfg.inflightTimeoutMs ?? 30_000;
  const tools = new Map<string, ProxyTool>();
  for (const t of [...TOOLS_BY_DOMAIN[cfg.domain], ...(cfg.extraTools ?? [])]) {
    if (t.domain !== cfg.domain) throw new Error(`tool ${t.name} belongs to ${t.domain}, not ${cfg.domain}`);
    if (cfg.domain === "finance" && t.tags?.some((x) => FINANCE_FORBIDDEN_TAGS.includes(x)))
      throw new Error(`finance proxy refuses tool ${t.name}: exec-like tags are forbidden`);
    tools.set(t.name, t);
  }

  const app = new Hono();
  const err = (c: any, status: number, code: string, message: string, extra: Record<string, string> = {}) =>
    c.json({ ok: false, error: { code, message } }, status, extra);
  const bearer = (c: any) => /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ?? ""; // a bare token is not a bearer token

  app.get("/health", (c) => c.json({ ok: true, domain: cfg.domain }));

  app.post("/v1/tools/:name", async (c) => {
    const name = c.req.param("name");
    const token = bearer(c);
    const caller = findCaller(cfg.callers, token);
    const taskId = c.req.header("x-task-id") ?? "";
    if (!caller) {
      const m = /^llht_(tech|finance)_/.exec(token);
      if (m && m[1] !== cfg.domain) {
        cfg.db.log(now(), null, name, taskId, "DOMAIN_TOKEN_MISMATCH");
        return err(c, 403, "DOMAIN_TOKEN_MISMATCH", "cross-domain host token rejected");
      }
      cfg.db.log(now(), null, name, taskId, "UNAUTHENTICATED");
      return err(c, 401, "UNAUTHENTICATED", "bad or missing token");
    }

    const tool = tools.get(name);
    if (!tool) { cfg.db.log(now(), caller.name, name, taskId, "NOT_FOUND"); return err(c, 404, "UNKNOWN_TOOL", `no tool "${name}" in the ${cfg.domain} domain`); }
    if (caller.allow && !caller.allow.includes(name)) {
      cfg.db.log(now(), caller.name, name, taskId, "FORBIDDEN");
      return err(c, 403, "FORBIDDEN", `caller ${caller.name} may not call ${name}`);
    }
    if (!taskId) return err(c, 400, "BAD_REQUEST", "X-Task-Id header required");

    let body: any;
    try { body = await c.req.json(); } catch { return err(c, 400, "BAD_REQUEST", "body must be JSON"); }
    const args = body?.args ?? {};
    for (const k of tool.required)
      if (args[k] === undefined || args[k] === null || args[k] === "")
        return err(c, 400, "BAD_ARGS", `missing required arg: ${k}`);

    const key = c.req.header("idempotency-key") ?? null;

    // Hard approval gate for write tools: requires a Gateway-signed proof bound to this exact call.
    if (tool.risk === "write") {
      const outboxId = c.req.header("x-outbox-id");
      const proof = c.req.header("x-approval-proof");
      if (!outboxId || !proof) {
        cfg.db.log(now(), caller.name, name, taskId, "APPROVAL_REQUIRED");
        return err(c, 403, "APPROVAL_REQUIRED", "write tools need a human-approval proof");
      }
      const rawSha = args && typeof args === "object" ? (args as Record<string, unknown>).candidateSha : undefined;
      const artifactHash = typeof rawSha === "string" && rawSha.length > 0 ? rawSha : undefined;
      const tNow = now();
      if (!verifyApprovalProof(cfg.approvalSecret, proof, { domain: cfg.domain, taskId, outboxId, tool: name, args, ...(artifactHash ? { artifactHash } : {}) }, { now: tNow })) {
        const exp = parseApprovalProofExpiry(proof);
        if (exp !== null && exp <= tNow) {
          cfg.db.log(tNow, caller.name, name, taskId, "APPROVAL_EXPIRED");
          return err(c, 403, "APPROVAL_EXPIRED", "approval proof has expired");
        }
        cfg.db.log(tNow, caller.name, name, taskId, "APPROVAL_INVALID");
        return err(c, 403, "APPROVAL_INVALID", "approval proof does not match this call");
      }
    }

    // Idempotency ledger
    const argsHash = sha(args);
    if (key) {
      const t = now();
      const verdict = cfg.db.db.transaction(() => {
        const row = cfg.db.db.prepare("SELECT * FROM idem WHERE key=?").get(key) as any;
        if (!row) {
          cfg.db.db.prepare("INSERT INTO idem(key,tool,task_id,args_hash,status,started_at) VALUES (?,?,?,?, 'IN_FLIGHT', ?)").run(key, name, taskId, argsHash, t);
          return { kind: "run" as const };
        }
        if (row.args_hash !== argsHash || row.tool !== name) return { kind: "mismatch" as const };
        if (row.status !== "IN_FLIGHT") return { kind: "replay" as const, row };
        // Reentrant tools dedupe on the key themselves (sandbox_jobs), so a concurrent call joins that.
        if (tool.reentrant) return { kind: "run" as const };
        if (t - row.started_at > inflightTimeout) {
          // dead attempt; re-execute — fixture writes dedupe on world_effects.idem_key, live external writes
          // go through externalOnce (replay or 409 OUTCOME_UNKNOWN, never a blind second send)
          cfg.db.db.prepare("UPDATE idem SET started_at=? WHERE key=?").run(t, key);
          return { kind: "run" as const };
        }
        return { kind: "busy" as const };
      }).immediate();
      if (verdict.kind === "mismatch") return err(c, 422, "IDEMPOTENCY_KEY_REUSED", "same Idempotency-Key used with a different request");
      if (verdict.kind === "busy") return err(c, 409, "IN_FLIGHT", "a request with this key is still being processed", { "retry-after": "2" });
      if (verdict.kind === "replay") {
        cfg.db.log(now(), caller.name, name, taskId, "REPLAY");
        return c.body(verdict.row.response, verdict.row.http_status, { "content-type": "application/json", "idempotent-replay": "true" });
      }
    }

    let status = 200;
    let payload: any;
    let retryable = false;
    try {
      const result = await tool.handler(args, {
        domain: cfg.domain,
        vault,
        world: cfg.db,
        now: now(),
        taskId,
        idempotencyKey: key,
        timers: cfg.timers,
        sandbox: cfg.sandbox,
        gitee: cfg.gitee,
        financeLedger: cfg.financeLedger,
        dingtalkSender: cfg.dingtalkSender,
      });
      payload = { ok: true, result };
    } catch (e) {
      if (e instanceof ToolError) {
        status = e.status;
        retryable = e.retryable;
        payload = { ok: false, error: { code: e.code, message: e.message, ...(e.retryable ? { retryable: true } : {}) } };
      } else {
        // Unexpected: outcome unknown. Do NOT cache; leave IN_FLIGHT so a retry re-checks after the timeout.
        cfg.db.log(now(), caller.name, name, taskId, "CRASH", String((e as Error)?.message));
        return err(c, 500, "INTERNAL", "tool failed unexpectedly");
      }
    }
    let text = JSON.stringify(payload);
    let outcome = status === 200 ? "OK" : "ERROR";
    const textLower = text.toLowerCase();
    const basicUsers = new Set(["oauth2", ...(cfg.gitUsername ? [cfg.gitUsername] : [])]);
    const hasSecretLeak =
      vault.values().some((s) => {
        if (text.includes(s)) return true;
        const enc = encodeURIComponent(s);
        if (enc !== s && textLower.includes(enc.toLowerCase())) return true;
        if (text.includes(Buffer.from(s, "utf8").toString("base64"))) return true;
        for (const u of basicUsers) {
          if (text.includes(Buffer.from(`${u}:${s}`, "utf8").toString("base64"))) return true;
        }
        return false;
      }) || (status >= 400 && hasAuthorizationCredential(text));
    if (hasSecretLeak) {
      outcome = "SECRET_LEAK_BLOCKED";
      status = 500;
      text = JSON.stringify({ ok: false, error: { code: "SECRET_LEAK_BLOCKED", message: "response contained a vault secret" } });
    }
    // A reentrant sandbox can retry immediately. Keep the request fingerprint but never cache a daemon
    // outage or occupied orphan slot as a terminal result.
    if (key && !retryable) {
      cfg.db.db.prepare("UPDATE idem SET status=?, http_status=?, response=?, finished_at=? WHERE key=?")
        .run(status === 200 ? "DONE" : "ERROR", status, text, now(), key);
    }
    cfg.db.log(now(), caller.name, name, taskId, outcome, key ? { key } : undefined);
    return c.body(text, status as any, { "content-type": "application/json" });
  });

  // Console-only introspection of the mock outside world.
  app.get("/v1/_world", (c) => {
    if (!tokenEquals(bearer(c), cfg.adminToken)) return err(c, 401, "UNAUTHENTICATED", "admin token required");
    const taskId = c.req.query("taskId") || undefined;
    return c.json({ domain: cfg.domain, effects: cfg.db.world(taskId), calls: taskId ? [] : cfg.db.callLog().slice(-100) });
  });

  // Gateway-only: the host-verified sandbox result behind an approval card (changed files, checks), never LLM text.
  // With ?base=<branch> (git_create_pr cards) or ?prNumber=<n> (git_merge_pr cards) and a live adapter, also returns
  // the paths a merge into the current remote base would change, using the same checks push/merge run (G4-M1, G5-M1).
  app.get("/v1/_sandbox/:taskId/:sha", async (c) => {
    if (!tokenEquals(bearer(c), cfg.adminToken)) return err(c, 401, "UNAUTHENTICATED", "admin token required");
    const taskId = c.req.param("taskId");
    const candidateSha = c.req.param("sha");
    const ev = cfg.db.sandboxEvidence(taskId, candidateSha);
    const giteeAutoApprovePr = Boolean(cfg.giteeAutoApprovePr);
    if (!ev) {
      return c.json({ ok: false, error: { code: "NOT_FOUND", message: "no finished sandbox job for this task and sha" }, giteeAutoApprovePr }, 404);
    }
    const base = c.req.query("base");
    const rawPr = c.req.query("prNumber");
    let mergePreview: { base: string; baseSha: string; paths: string[] } | { base: string; error: { code: string; message: string } } | undefined;
    if ((base || rawPr) && cfg.gitee?.previewCandidate) {
      if (rawPr !== undefined) {
        if (!/^[1-9]\d*$/.test(rawPr) || !Number.isSafeInteger(Number(rawPr))) {
          mergePreview = { base: `#${rawPr}`, error: { code: "BAD_ARGS", message: `invalid prNumber: ${JSON.stringify(rawPr)}` } };
        } else {
          try {
            mergePreview = await cfg.gitee.previewCandidate({
              candidateSha,
              prNumber: Number(rawPr),
              taskId,
              token: vault.get("GIT_TOKEN"),
              world: cfg.db,
              timeoutMs: 8_000,
            });
          } catch (e) {
            if (!(e instanceof ToolError)) throw e;
            if (e.status >= 500) return err(c, e.status as any, e.code, e.message);
            mergePreview = { base: `#${rawPr}`, error: { code: e.code, message: e.message } };
          }
        }
      } else if (base) {
        try {
          mergePreview = await cfg.gitee.previewCandidate({
            candidateSha,
            base,
            taskId,
            token: vault.get("GIT_TOKEN"),
            world: cfg.db,
            timeoutMs: 8_000,
          });
        } catch (e) {
          if (!(e instanceof ToolError)) throw e;
          if (e.status >= 500) return err(c, e.status as any, e.code, e.message);
          mergePreview = { base, error: { code: e.code, message: e.message } };
        }
      }
    }
    return c.json({ ok: true, ...ev, ...(mergePreview ? { mergePreview } : {}), giteeAutoApprovePr });
  });

  return app;
}
