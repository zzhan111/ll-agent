import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { constants as bufferConstants } from "node:buffer";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolError } from "./vault.js";
import type { ProxyDb } from "./world.js";

export const MAX_LOCAL_CHECK_ROUNDS = 2;
/** Longest string V8 can build; larger text output is refused instead of throwing in a callback. */
const MAX_STRING_LENGTH = bufferConstants.MAX_STRING_LENGTH;

/** Paths a sandbox may never change, wherever they sit in the tree (matched case-insensitively). */
export const PROTECTED_PATH_PATTERNS = [
  "**/.git",
  "**/.git/**",
  ".github/**",
  ".gitee/**",
  ".gitlab-ci.yml",
  "**/.gitattributes",
  "**/.gitmodules",
  "**/Dockerfile*",
  "**/docker-compose*.yml",
  "**/docker-compose*.yaml",
  "**/.env",
  "**/.env.*",
  "**/compose*.yml",
  "**/compose*.yaml",
  "**/.gitignore",
  "**/.dockerignore",
  "docs/invariants.json",
  "docs/services.json",
  ".dependency-cruiser.cjs",
  "scripts/cockpit/**",
];

const FORBIDDEN_SANDBOX_ENV_RE =
  /^(GIT_TOKEN|GIT_CONFIG_|GIT_ASKPASS|GITEE_|APPROVAL_SECRET|ADMIN_TOKEN|INTERNAL_TOKEN|CONSOLE_TOKEN|CONSOLE_USERS|DINGTALK_|WECOM_|ERP_|SENTRY_|VAULT_|HOST_TOKEN|LLM_API_KEY|OPENAI_)|(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)$/i;

/** Compose service names of the control plane; the sandbox's LLM endpoint may never be one of them. */
const CONTROL_PLANE_HOSTS = new Set(["gateway", "proxy-tech", "proxy-finance", "timer", "host-tech", "host-finance", "console"]);
const CONTROL_PATH_SEGMENT = /^(mcp|admin|internal|api|_world|tools|approvals|console)$/i;

function globToRegex(pattern: string, flags = ""): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re, flags);
}

/**
 * Canonical repo-relative path or a 403. No normalisation is attempted on purpose: `./a`, `a//b`, `a/./b`,
 * `..`, absolute/drive paths, backslashes and NUL are all refused, so one file has exactly one spelling.
 */
export function normalizeRepoPath(raw: unknown): string {
  const s = String(raw ?? "");
  const unsafe =
    !s ||
    s.includes("\0") ||
    s.includes("\\") ||
    s.startsWith("/") ||
    /^[A-Za-z]:/.test(s) ||
    s.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
  if (unsafe) throw new ToolError("OWNED_PATHS_VIOLATION", `unsafe path rejected: ${JSON.stringify(s)}`, 403);
  return s;
}

const PROTECTED_REGEXES = PROTECTED_PATH_PATTERNS.map((p) => globToRegex(p, "i"));
/** True when a repo-relative path matches a protected pattern (case-insensitive). */
export function isProtectedPath(rawFile: string): boolean {
  const file = normalizeRepoPath(rawFile);
  return PROTECTED_REGEXES.some((rx) => rx.test(file));
}

export function assertOwnedPaths(changedFiles: string[], ownedPaths: string[]): void {
  if (!Array.isArray(ownedPaths) || ownedPaths.length === 0) {
    throw new ToolError("OWNED_PATHS_REQUIRED", "owned_paths must be a non-empty list", 400);
  }
  const protectedRegexes = PROTECTED_PATH_PATTERNS.map((p) => globToRegex(p, "i"));
  const ownedRegexes = ownedPaths.map((p) => globToRegex(normalizeRepoPath(String(p).replace(/^\.\//, ""))));
  for (const rawFile of changedFiles) {
    const file = normalizeRepoPath(rawFile);
    if (protectedRegexes.some((rx) => rx.test(file))) {
      throw new ToolError("OWNED_PATHS_VIOLATION", `protected path cannot be modified by sandbox: ${file}`, 403);
    }
    if (!ownedRegexes.some((rx) => rx.test(file))) {
      throw new ToolError("OWNED_PATHS_VIOLATION", `path outside owned_paths: ${file}`, 403);
    }
  }
}

/**
 * The sandbox may only talk to a pure inference endpoint: an http(s) base URL whose path ends in `/v1`,
 * with no percent-encoding, query, credentials, control-plane path segments or control-plane hosts.
 * With `allowedHosts` (required in docker mode) the host must be listed exactly; link-local/metadata IPs are always refused.
 */
export function assertInferenceOnlyUrl(rawUrl: string, allowedHosts?: string[]): string {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", `invalid LLM proxy URL: ${rawUrl}`, 400);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", `disallowed LLM proxy protocol: ${u.protocol}`, 400);
  }
  if (u.username || u.password) {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", "LLM proxy URL must not embed credentials", 400);
  }
  if (u.search || u.hash || u.pathname.includes("%")) {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", "LLM proxy URL must not carry a query, fragment or percent-encoding", 400);
  }
  const segs = u.pathname.split("/").filter(Boolean);
  if (segs.some((s) => CONTROL_PATH_SEGMENT.test(s))) {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", `sandbox may not reach control/MCP path: ${u.pathname}`, 400);
  }
  if (segs[segs.length - 1]?.toLowerCase() !== "v1") {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", `LLM proxy URL must be an inference base ending in /v1: ${u.pathname}`, 400);
  }
  // `gateway.` and `gateway` are the same name; compare without trailing dots and without network suffixes.
  const hostname = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (CONTROL_PLANE_HOSTS.has(hostname) || CONTROL_PLANE_HOSTS.has(hostname.split(".")[0]!)) {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", `sandbox may not reach control-plane host: ${u.hostname}`, 400);
  }
  const host = u.port ? `${hostname}:${u.port}` : hostname;
  if (allowedHosts?.length) {
    if (!allowedHosts.map((h) => h.toLowerCase()).includes(host)) {
      throw new ToolError("UNSAFE_LLM_PROXY_URL", `LLM proxy host not in allowlist: ${u.host}`, 400);
    }
  }
  const ip = hostname.replace(/^\[|\]$/g, "");
  // IPv4-mapped IPv6 (::ffff:169.254.169.254 is normalised by URL to ::ffff:a9fe:a9fe) counts as its IPv4 form.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  const v4 = mapped ? [parseInt(mapped[1]!, 16) >> 8, parseInt(mapped[1]!, 16) & 255, parseInt(mapped[2]!, 16) >> 8, parseInt(mapped[2]!, 16) & 255].join(".") : ip;
  if (isIP(ip) && (/^169\.254\./.test(v4) || /^fe80:/i.test(ip) || v4 === "0.0.0.0" || ip === "::")) {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", `link-local / metadata address refused: ${u.host}`, 400);
  }
  return `${u.protocol}//${host}/${segs.join("/")}`;
}

export function assertZeroSecretSandboxEnv(env: Record<string, string>): void {
  for (const k of Object.keys(env)) {
    if (env[k] && FORBIDDEN_SANDBOX_ENV_RE.test(k)) {
      throw new ToolError("SANDBOX_SECRET_LEAK", `forbidden secret in sandbox env: ${k}`, 500);
    }
  }
}

/** Deterministic per idempotency key, so a restarted proxy finds the container a crashed attempt started. */
export function sandboxContainerId(idemKey: string): string {
  return `ll-sb-${createHash("sha256").update(idemKey).digest("hex").slice(0, 16)}`;
}

export interface SandboxBlueprintInput {
  taskId: string;
  idemKey: string;
  taskPrompt: string;
  ownedPaths: string[];
  baseRef?: string;
  checks?: string[];
}

export interface SandboxRunInput extends SandboxBlueprintInput {
  /** Persisted in sandbox_jobs before the driver is called. */
  containerId: string;
  llmProxyUrl: string;
  env: Record<string, string>;
}

export interface SandboxDriverResult {
  containerId: string;
  candidateSha: string;
  /** Commit the sandbox started from (host-resolved). */
  baseSha?: string;
  /** Remote branch the base commit was synced from (remote-sync mode only). */
  baseBranch?: string;
  changedFiles: string[];
  diffSummary: string;
  checksSummary: string;
  rounds: number;
}

export interface SandboxDriver {
  /** Active/created containers, including survivors of a proxy restart, identified by their persisted names. */
  activeContainers?(): Promise<string[]>;
  /** Starts the job and collects its result. The container is kept until `cleanup` (so a crash can re-attach). */
  run(input: SandboxRunInput): Promise<SandboxDriverResult>;
  /** Collect the result of a container a previous (crashed) attempt started; null when it no longer exists. */
  reattach?(containerId: string, input: SandboxRunInput): Promise<SandboxDriverResult | null>;
  /** Make an accepted result durable (e.g. a git ref). Called only after the fuse and fence passed. */
  publish?(result: SandboxDriverResult): Promise<void>;
  /** Remove everything the job left behind. Called after the job's final state is persisted. */
  cleanup?(containerId: string): Promise<void>;
}

export interface SandboxBlueprintResult extends SandboxDriverResult {
  reattached: boolean;
  launchCount: number;
}

export function createFixtureSandboxDriver(): SandboxDriver {
  return {
    async run(input) {
      const sha = createHash("sha256").update(`${input.idemKey}:${input.taskPrompt}`).digest("hex").slice(0, 12);
      const sampleFile = input.ownedPaths[0]?.replace(/\*\*.*$/, "fix.ts").replace(/\*$/, "fix.ts") || "src/fix.ts";
      return {
        containerId: input.containerId,
        candidateSha: sha,
        changedFiles: [sampleFile],
        diffSummary: `1 file changed (${sampleFile})`,
        checksSummary: (input.checks?.length ? input.checks : ["typecheck", "check:arch", "test"]).join(" ✔, ") + " ✔",
        rounds: 1,
      };
    },
  };
}

// ------------------------------------------------------------------ host commands

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Raw stdout, for binary output (tar archives). */
  raw: Buffer;
  timedOut?: boolean;
}
export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  input?: Buffer;
  env?: Record<string, string>;
  maxBytes?: number;
  /** Binary stdout (tar streams): only `raw` is filled, `stdout` stays "" (no UTF-8 decode, no string size limit). */
  binary?: boolean;
}
export type ExecFn = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

/** Child processes get a minimal environment: the proxy's secrets never reach docker or git. */
export function minimalExecEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "Path", "SystemRoot", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"])
    if (env[k]) out[k] = env[k]!;
  // Untranslated output: classifiers match `fatal:`/`error:`, which a zh_CN git would print as `致命错误：` (G4-S2).
  out.LC_ALL = "C";
  out.LANGUAGE = "";
  return out;
}

/**
 * Runs a command; never rejects for a non-zero exit, a timeout (code 124, `timedOut`) or oversized output.
 * Only a missing binary or a spawn failure rejects, as a ToolError, so callers always get a clean HTTP error.
 */
export const defaultExec: ExecFn = (cmd, args, opts = {}) =>
  new Promise((resolvePromise, reject) => {
    const maxBytes = opts.maxBytes ?? 64 * 1024 * 1024;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: { ...minimalExecEnv(), ...opts.env }, windowsHide: true });
    } catch (e) {
      return reject(new ToolError("SANDBOX_HOST_ERROR", `cannot run ${cmd}: ${(e as Error).message}`, 502));
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let timedOut = false;
    let overflow = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs ?? 60_000);
    child.stdout!.on("data", (d: Buffer) => {
      outBytes += d.length;
      if (outBytes > maxBytes) {
        overflow = true;
        child.kill("SIGKILL");
      } else out.push(d);
    });
    child.stderr!.on("data", (d: Buffer) => {
      if (err.reduce((n, b) => n + b.length, 0) < 64 * 1024) err.push(d);
    });
    child.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        new ToolError(
          e.code === "ENOENT" ? "SANDBOX_TOOL_MISSING" : "SANDBOX_HOST_ERROR",
          e.code === "ENOENT" ? `${cmd} is not installed on the proxy host` : `${cmd}: ${e.message}`,
          502,
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // Everything in here runs in an event callback: a throw would crash the proxy, so it must become a ToolError.
      try {
        if (overflow) return reject(new ToolError("SANDBOX_OUTPUT_TOO_LARGE", `${cmd} ${args[0]} produced more than ${maxBytes} bytes`, 502));
        const raw = Buffer.concat(out);
        out.length = 0;
        if (!opts.binary && raw.length > MAX_STRING_LENGTH)
          return reject(new ToolError("SANDBOX_OUTPUT_TOO_LARGE", `${cmd} ${args[0]} produced ${raw.length} bytes, too much to read as text`, 502));
        const stdout = opts.binary ? "" : raw.toString("utf8");
        resolvePromise({ code: timedOut ? 124 : (code ?? 128), stdout, stderr: Buffer.concat(err).toString("utf8"), raw, timedOut });
      } catch (e) {
        reject(new ToolError("SANDBOX_HOST_ERROR", `${cmd} ${args[0]}: ${(e as Error).message}`, 502));
      }
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(opts.input ?? undefined);
  });

/**
 * A git revision the sandbox may start from: no option-looking or control characters, and it is resolved
 * to a commit SHA by the host before anything else sees it.
 */
export function assertSafeBaseRef(ref: string): string {
  if (!ref || ref.length > 200 || ref.startsWith("-") || /[\x00-\x20\x7f\\]|\.\.|@\{|:/.test(ref)) {
    throw new ToolError("BAD_ARGS", `unsafe base_ref: ${JSON.stringify(ref)}`, 400);
  }
  return ref;
}

/** Validates a short branch name per git check-ref-format rules (not refs/*, HEAD, @, or option-looking). */
export function assertSafeBranchName(branch: string): string {
  if (
    !branch ||
    branch.length > 200 ||
    branch === "@" ||
    /^HEAD$/i.test(branch) ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.startsWith(".") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.startsWith("refs/") ||
    branch.includes("//") ||
    /[\x00-\x20\x7f\\~^:?*[]|\.\.|@\{/.test(branch) ||
    branch.split("/").some((seg) => !seg || seg.startsWith(".") || seg.endsWith(".lock"))
  ) {
    throw new ToolError("BAD_ARGS", `unsafe branch name: ${JSON.stringify(branch)}`, 400);
  }
  return branch;
}

/** Validates a branch prefix allowlist entry (non-empty, ends with "/", and forms valid git refs). */
export function assertSafeBranchPrefix(prefix: string): string {
  if (!prefix || !prefix.endsWith("/")) {
    throw new ToolError("BAD_ARGS", `branch prefix must be non-empty and end with "/": ${JSON.stringify(prefix)}`, 400);
  }
  try {
    assertSafeBranchName(`${prefix}x`);
  } catch {
    throw new ToolError("BAD_ARGS", `unsafe branch prefix: ${JSON.stringify(prefix)}`, 400);
  }
  return prefix;
}

/**
 * Validates a SANDBOX_ALLOWED_BASE_BRANCHES entry: either an exact safe branch name (e.g. "master", "main")
 * or a prefix pattern ending in "/*" (e.g. "release/*") (G5-M2).
 */
export function assertSafeBaseBranchPattern(pattern: string): string {
  if (!pattern) {
    throw new ToolError("BAD_ARGS", `base branch allowlist entry must not be empty`, 400);
  }
  if (pattern.endsWith("/*")) {
    assertSafeBranchPrefix(pattern.slice(0, -1));
    return pattern;
  }
  return assertSafeBranchName(pattern);
}

/** Returns true when `allowlist` is empty (unrestricted) or `branch` matches an exact name or `prefix/*` entry. */
export function isAllowedBaseBranch(branch: string, allowlist: readonly string[]): boolean {
  if (!allowlist.length) return true;
  return allowlist.some((p) => (p.endsWith("/*") ? branch.startsWith(p.slice(0, -1)) : branch === p));
}

/** Returns the commit SHA from `git ls-remote` output matching `expectedRef` exactly (avoids suffix tail-matching). */
export function lsRemoteExactRefSha(stdout: string, expectedRef: string): string | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const [sha, ref] = line.split("\t");
    if (ref?.trim() === expectedRef && sha && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(sha.trim())) {
      return sha.trim().toLowerCase();
    }
  }
  return undefined;
}

/** Checks whether `git ls-remote` output contains an exact match for `expectedRef` (avoids tail-suffix matching). */
export function lsRemoteHasExactRef(stdout: string, expectedRef: string): boolean {
  return lsRemoteExactRefSha(stdout, expectedRef) !== undefined;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Derives a credential-free HTTPS Git URL from a Gitee API base URL and owner/repo. */
export function deriveGiteeGitUrl(owner: string, repo: string, apiBase?: string): string {
  const raw = apiBase?.trim() || "https://gitee.com/api/v5";
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`GITEE_API_BASE must use http(s): ${u.protocol}`);
  }
  if (u.username || u.password) {
    throw new Error("GITEE_API_BASE must not embed credentials");
  }
  if (u.search || u.hash) {
    throw new Error("GITEE_API_BASE must not contain query or fragment");
  }
  return `${u.origin}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`;
}

/**
 * Scrubs literal secrets (raw and URL-encoded) plus embedded URL credentials, token query parameters,
 * and Authorization headers before any truncation, logging, or error return.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (!s) continue;
    out = out.split(s).join("[redacted]");
    const enc = encodeURIComponent(s);
    if (enc !== s) {
      // Case-insensitive match so lowercase percent-encoding (%2b/%2f) from proxies is also scrubbed (G2-M2).
      out = out.replace(new RegExp(escapeRegExp(enc), "gi"), "[redacted]");
    }
  }
  // Scrub both user:pass@ and single-segment token@ URL userinfo.
  out = out.replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1[redacted]@");
  out = out.replace(/([?&](?:access_token|private_token|token)=)[^&\s"'<>]+/gi, "$1[redacted]");
  // Cover plain headers (Authorization: Bearer ...), JSON ("Authorization":"Bearer ..."), and escaped JSON inside strings (\"Authorization\":\"Bearer ...\").
  // Any value length, any escaping depth; stop at quotes, backslashes and closing brackets so `[... Bearer x]` keeps its `]` (G4-M2).
  out = out.replace(/(\bAuthorization(?:\\*["'])?\s*:\s*(?:\\*["'])?(?:Basic|Bearer)\s+)(?!\[redacted\])[^\s"',}\]\\]+/gi, "$1[redacted]");
  return out;
}

/** Summarizes already-redacted git stderr, keeping tail diagnostic lines when long banners precede the real error. */
export function summarizeStderr(redacted: string, max = 300): string {
  const trimmed = redacted.trim();
  if (trimmed.length <= max) return trimmed;
  const diag = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^(?:error:|fatal:|!\s|remote:)/i.test(l));
  const picked = diag.length ? diag.join(" | ") : trimmed;
  return picked.length <= max ? picked : picked.slice(-max);
}

/**
 * Builds non-interactive git auth env vars via GIT_CONFIG_* so:
 * - global/system gitconfig and URL-scoped credential helpers are isolated and disabled;
 * - the token never appears in URLs, CLI args, .git/config or logs;
 * - Windows Git Credential Manager never pops up or hangs (credential.helper= + core.askPass= + GCM_INTERACTIVE=never);
 * - the Basic Authorization header is scoped strictly to the target HTTP(S) origin.
 */
export function gitRemoteAuthEnv(
  remoteUrl: string,
  token: string,
  username = "oauth2",
): { env: Record<string, string>; secrets: string[] } {
  const entries: [string, string][] = [
    ["credential.helper", ""],
    ["core.askPass", ""],
  ];
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  const secrets: string[] = [];
  if (token) secrets.push(token, Buffer.from(token, "utf8").toString("base64"));

  if (/^https?:\/\//i.test(remoteUrl)) {
    const u = new URL(remoteUrl);
    if (u.username || u.password) {
      throw new ToolError("BAD_ARGS", "git remote URL must not embed credentials", 400);
    }
    if (u.search || u.hash) {
      throw new ToolError("BAD_ARGS", "git remote URL must not contain query or fragment", 400);
    }
    // Block URL-scoped credential.<url>.helper entries in .git/config (origin, origin/, and full repo URL).
    const helperUrls = new Set([u.origin, `${u.origin}/`]);
    if (u.pathname && u.pathname !== "/") helperUrls.add(`${u.origin}${u.pathname}`);
    for (const h of helperUrls) entries.push([`credential.${h}.helper`, ""]);

    const b64 = Buffer.from(`${username}:${token}`).toString("base64");
    entries.push([`http.${u.origin}/.extraHeader`, `Authorization: Basic ${b64}`]);
    secrets.push(b64);
  } else if (remoteUrl.startsWith("-")) {
    throw new ToolError("BAD_ARGS", `unsafe git remote URL: ${JSON.stringify(remoteUrl)}`, 400);
  }

  env.GIT_CONFIG_COUNT = String(entries.length);
  entries.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return { env, secrets };
}

/** Rewrites every ustar header in place (fixing its checksum). Stops at the end-of-archive block. */
function rewriteTarHeaders(tar: Buffer, edit: (header: Buffer, body: Buffer) => void): Buffer {
  for (let off = 0; off + 512 <= tar.length; ) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const sizeField = header.subarray(124, 136);
    const size = sizeField[0]! & 0x80 ? NaN : parseInt(sizeField.toString("ascii").replace(/\0.*$/, "").trim() || "0", 8);
    const end = off + 512 + Math.ceil(size / 512) * 512;
    if (!Number.isSafeInteger(size) || size < 0 || end > tar.length)
      throw new ToolError("SANDBOX_BAD_OUTPUT", `malformed tar header at offset ${off}`, 502);
    edit(header, tar.subarray(off + 512, off + 512 + size));
    header.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    off = end;
  }
  return tar;
}
const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, "0") + "\0";
/** Largest id an ustar 8-byte numeric field holds. */
const MAX_TAR_ID = 0o7777777;

/** Sets every entry's owner to uid:gid in place (git archive writes root), so a non-root sandbox can edit the files. */
export function chownTar(tar: Buffer, uid: number, gid: number): Buffer {
  if (!(uid >= 0 && uid <= MAX_TAR_ID && gid >= 0 && gid <= MAX_TAR_ID)) throw new Error(`uid/gid out of tar range: ${uid}:${gid}`);
  return rewriteTarHeaders(tar, (h) => {
    h.write(oct(uid, 8), 108, "ascii");
    h.write(oct(gid, 8), 116, "ascii");
    h.fill(0, 265, 329); // uname/gname: numeric ids only
  });
}

/**
 * Normalises modes in a tar copied out of a sandbox: directories 0755, files 0644 (0755 if any exec bit). A
 * sandbox can chmod its own files to 0500 or 0000; without this the host could not extract or delete the copy.
 */
export function normalizeTarModes(tar: Buffer): Buffer {
  const unsafePath = (p: string) => p.startsWith("/") || p.split("/").includes("..");
  const cstr = (b: Buffer) => b.toString("utf8").replace(/\0.*$/s, "");
  return rewriteTarHeaders(tar, (h, body) => {
    const type = String.fromCharCode(h[156] || 0x30);
    const refuse = (why: string) => {
      throw new ToolError("OWNED_PATHS_VIOLATION", `sandbox output holds ${why}; only regular files, directories and symlinks may leave a sandbox`, 403);
    };
    if (type === "x" || type === "g") {
      // pax records "<len> key=value\n": a path override must be as safe as a header name
      for (const m of body.toString("utf8").matchAll(/\d+ (path)=([^\n]*)\n/g)) if (unsafePath(m[2]!)) refuse(`a pax ${m[1]} outside the workspace (${m[2]})`);
      return;
    }
    if (type === "L" || type === "K") {
      // K and pax linkpath are symlink targets, not extraction paths; like short linkname, the git fence judges them.
      if (type === "L" && unsafePath(cstr(body))) refuse(`a long name outside the workspace (${cstr(body)})`);
      return;
    }
    const prefix = cstr(h.subarray(345, 500));
    const name = (prefix ? `${prefix}/` : "") + cstr(h.subarray(0, 100));
    if (unsafePath(name)) refuse(`an entry outside the workspace (${name})`);
    // Symlinks pass here and are judged by the git-based fence (tracked repo symlinks are legitimate);
    // hard links, devices, FIFOs and anything unknown never reach the disk.
    if (!["0", "5", "2"].includes(type)) refuse(`a special file (tar type ${JSON.stringify(type)}): ${name}`);
    const mode = parseInt(h.subarray(100, 108).toString("ascii").replace(/\0.*$/, "").trim() || "0", 8);
    h.write(oct(type === "5" ? 0o755 : mode & 0o111 ? 0o755 : 0o644, 8), 100, "ascii");
  });
}

/** rm -rf that also works on a tree containing directories we lack write or search permission on. */
export function forceRemove(path: string) {
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch (e) {
    if (!["EACCES", "EPERM", "ENOTEMPTY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
  }
  const open = (p: string) => {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isFile()) {
      try {
        chmodSync(p, 0o600); // Windows refuses to delete read-only files
      } catch {
        /* reported by rmSync below */
      }
    }
    if (!st.isDirectory()) return; // never follows symlinks
    try {
      chmodSync(p, 0o700);
    } catch {
      /* not ours: the rmSync below reports it */
    }
    for (const n of readdirSync(p)) open(join(p, n));
  };
  open(path);
  rmSync(path, { recursive: true, force: true });
}

/** Tar archive holding just the `./` directory entry, so the workspace root itself gets the sandbox owner. */
function rootDirEntry(uid: number, gid: number): Buffer {
  const h = Buffer.alloc(512);
  h.write("./", 0, "ascii");
  h.write("0000755\0", 100, "ascii");
  h.write("00000000000\0", 124, "ascii");
  h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136, "ascii");
  h.write("5", 156, "ascii");
  h.write("ustar\0" + "00", 257, "ascii");
  return chownTar(h, uid, gid);
}

// ------------------------------------------------------------------ docker driver

export interface DockerSandboxOptions {
  image: string;
  /** Git checkout the sandbox branches from. Read by host-side git only; never mounted into a container. */
  repoRoot: string;
  /** Scratch space for copying results out of containers. Default: <tmpdir>/ll-sandbox. */
  scratchDir?: string;
  network?: string;
  /** Numeric uid:gid the sandbox runs as; workspace files are owned by it. */
  user?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  timeoutMs?: number;
  exec?: ExecFn;
  /** Optional allowlist of trusted base branch names or `prefix/*` patterns (empty = unrestricted) (G5-M2). */
  allowedBaseBranches?: string[];
  /** When set (e.g. GITEE_MODE=live), fetch remote branches before each run so base_ref uses the latest commit. */
  remoteSync?: {
    remoteUrl: string;
    getToken: () => string;
    username?: string;
  };
}

/** Parses the container's last stdout line as JSON; anything else is a clean 502, not a crash. */
function parseContainerReport(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split("\n").filter((l) => l.trim()).pop() ?? "";
  try {
    const v = JSON.parse(line);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    /* fall through */
  }
  throw new ToolError("SANDBOX_BAD_OUTPUT", "sandbox did not end its output with a JSON report line", 502);
}

/** Integer in [1, MAX_LOCAL_CHECK_ROUNDS]; above is the fuse (429), anything else is bad output. */
export function checkedRounds(raw: unknown): number {
  const n = Number(raw ?? 1);
  if (!Number.isInteger(n) || n < 1) throw new ToolError("SANDBOX_BAD_OUTPUT", `invalid rounds reported: ${JSON.stringify(raw)}`, 502);
  if (n > MAX_LOCAL_CHECK_ROUNDS) throw new ToolError("CHECK_FUSE_TRIPPED", `local checks exceeded ${MAX_LOCAL_CHECK_ROUNDS} rounds`, 429);
  return n;
}

/**
 * Host-path-free design (works the same against Linux dockerd and Docker Desktop on Windows/macOS, and when
 * the proxy itself runs in a container talking to the host daemon): the base commit is resolved and exported
 * with `git archive` on the proxy side and streamed into the container's private anonymous volume with
 * `docker cp`; nothing on the host is bind-mounted. After the container exits its /workspace is copied out
 * to a fresh scratch directory, and the host — not the container — computes the change set with git against
 * the base commit (temporary index, explicit git dir, no hooks/excludes/pathspec magic), refuses symlinks,
 * special files and anything outside owned_paths, and writes the candidate commit. The container's claims
 * about files or SHAs are never used. The container is kept until `cleanup`, so a crashed proxy re-attaches.
 */
export function createDockerSandboxDriver(opts: DockerSandboxOptions): SandboxDriver {
  const exec = opts.exec ?? defaultExec;
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const scratch = opts.scratchDir ?? join(tmpdir(), "ll-sandbox");
  const user = opts.user ?? "1000:1000";
  const [uid, gid] = user.split(":").map(Number) as [number, number];
  if (!/^\d+:\d+$/.test(user) || uid === 0 || uid > MAX_TAR_ID || gid > MAX_TAR_ID)
    throw new Error(`sandbox user must be a numeric non-root uid:gid (ids up to ${MAX_TAR_ID}), got ${user}`);
  const allowedBaseBranches = (opts.allowedBaseBranches ?? []).map((p) => assertSafeBaseBranchPattern(p));
  const outDir = (id: string) => join(scratch, id);
  const indexFile = (id: string) => join(scratch, `${id}.index`);

  const must = async (cmd: string, args: string[], o: ExecOptions = {}) => {
    const r = await exec(cmd, args, o);
    if (r.timedOut) throw new ToolError("SANDBOX_TIMEOUT", `${cmd} ${args[0]} timed out`, 504, cmd === "docker");
    if (r.code !== 0) throw new ToolError("SANDBOX_HOST_ERROR", `${cmd} ${args[0]} failed (${r.code}): ${r.stderr.slice(0, 300)}`, 502, cmd === "docker");
    return r;
  };
  /** Host-side git: fixed repo, no hooks, no user excludes, literal paths, never trusts repo ownership checks. */
  const git = (args: string[], o: ExecOptions = {}) =>
    must(
      "git",
      [
        "-c", "safe.directory=*", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
        "-c", "core.excludesFile=/dev/null", "-c", "core.autocrlf=false", "-c", "core.symlinks=true",
        "--literal-pathspecs", "-C", opts.repoRoot, ...args,
      ],
      o,
    );

  /** Host-side files of one job: the copied-out tree, the temporary index, and a lock a crashed git may leave. */
  const removeScratch = (id: string) => {
    forceRemove(outDir(id));
    rmSync(indexFile(id), { force: true });
    rmSync(`${indexFile(id)}.lock`, { force: true });
  };
  async function cleanup(id: string) {
    await exec("docker", ["rm", "-f", "-v", id]).catch(() => null);
    removeScratch(id);
  }

  async function collect(id: string, input: SandboxRunInput): Promise<SandboxDriverResult> {
    const inspect = await must("docker", ["inspect", "-f", '{{index .Config.Labels "ll.base"}} {{index .Config.Labels "ll.branch"}}', id]);
    const [baseSha = "", branchLabel] = inspect.stdout.trim().split(/\s+/);
    let baseBranch: string | undefined;
    try {
      baseBranch = branchLabel ? assertSafeBranchName(branchLabel) : undefined;
    } catch {
      baseBranch = undefined;
    }
    if (!/^[0-9a-f]{40,64}$/.test(baseSha)) throw new ToolError("SANDBOX_HOST_ERROR", "sandbox container has no base commit label", 502);

    const waited = await exec("docker", ["wait", id], { timeoutMs });
    if (waited.timedOut) {
      await exec("docker", ["kill", id]).catch(() => null);
      throw new ToolError("SANDBOX_TIMEOUT", `sandbox container ${id} did not finish in ${timeoutMs}ms`, 504);
    }
    if (waited.code !== 0) throw new ToolError("SANDBOX_HOST_ERROR", `docker wait ${id} failed (${waited.code}): ${waited.stderr.slice(0, 300)}`, 502, true);
    const exitCode = Number(waited.stdout.trim());
    const logs = await must("docker", ["logs", id], { maxBytes: 16 * 1024 * 1024 });
    if (exitCode !== 0) throw new ToolError("SANDBOX_FAILED", `sandbox exited with code ${exitCode}`, 502);
    const report = parseContainerReport(logs.stdout);
    const checksSummary = String(report.checksSummary ?? "unknown").slice(0, 2000);
    const reported = Number(report.rounds ?? 1);
    if (Number.isInteger(reported) && reported > MAX_LOCAL_CHECK_ROUNDS) {
      // Fuse tripped: nothing is copied out or committed; the runner records the checks and fails the job.
      return { containerId: id, candidateSha: baseSha, baseSha, changedFiles: [], diffSummary: "not collected (check fuse tripped)", checksSummary, rounds: reported };
    }
    const rounds = checkedRounds(reported);

    // Copy out as a tar stream with normalised modes: `docker cp <id>:<dir> <hostdir>` itself fails on a 0500
    // directory made by the sandbox, and would leave a tree the non-root proxy cannot delete.
    const out = outDir(id);
    removeScratch(id);
    mkdirSync(out, { recursive: true });
    const copied = await must("docker", ["cp", `${id}:/workspace/.`, "-"], { timeoutMs: 120_000, maxBytes: 512 * 1024 * 1024, binary: true });
    await must("tar", ["-x", "-f", "-", "-C", out, "--no-same-owner", "--no-same-permissions"], { input: normalizeTarModes(copied.raw), timeoutMs: 120_000 });

    const env = { GIT_INDEX_FILE: indexFile(id) };
    const wt = ["--work-tree", out];
    await git(["read-tree", baseSha], { env });
    await git([...wt, "add", "-A"], { env, timeoutMs: 120_000 });
    const diff = await git(["diff-index", "--cached", "--name-only", "-z", "--no-renames", baseSha], { env });
    const changedFiles = diff.stdout.split("\0").filter(Boolean);
    assertOwnedPaths(changedFiles, input.ownedPaths);
    for (const f of changedFiles) {
      const parts = f.split("/");
      for (let i = 1; i <= parts.length; i++) {
        let st: ReturnType<typeof lstatSync> | null = null;
        try {
          st = lstatSync(join(out, ...parts.slice(0, i)));
        } catch {
          break; // deleted
        }
        const last = i === parts.length;
        if (st.isSymbolicLink() || (last ? !st.isFile() : !st.isDirectory())) {
          throw new ToolError("OWNED_PATHS_VIOLATION", `only regular files may change (symlink or special file): ${f}`, 403);
        }
      }
    }

    let candidateSha = baseSha;
    let diffSummary = "no changes";
    if (changedFiles.length) {
      const tree = (await git(["write-tree"], { env })).stdout.trim();
      const ident = { GIT_AUTHOR_NAME: "ll-sandbox", GIT_AUTHOR_EMAIL: "sandbox@ll-agent.invalid", GIT_COMMITTER_NAME: "ll-sandbox", GIT_COMMITTER_EMAIL: "sandbox@ll-agent.invalid" };
      candidateSha = (await git(["commit-tree", tree, "-p", baseSha, "-m", `sandbox ${input.taskId} (${id})`], { env: ident })).stdout.trim();
      diffSummary = (await git(["diff", "--shortstat", baseSha, candidateSha])).stdout.trim();
    }
    return {
      containerId: id,
      candidateSha,
      baseSha,
      ...(baseBranch ? { baseBranch } : {}),
      changedFiles,
      diffSummary,
      checksSummary,
      rounds,
    };
  }

  return {
    async activeContainers() {
      const r = await must("docker", ["ps", "-a", "--filter", "label=ll.sandbox=1", "--format", "{{.Names}} {{.State}}"]);
      return r.stdout.trim().split(/\r?\n/).filter(Boolean).flatMap((line) => {
        const [name, state] = line.trim().split(/\s+/);
        // Only containers that may actually be running/attached to ll-sandbox occupy a concurrency slot.
        // A "created" container never started and can never exit on its own; counting it would deadlock all jobs.
        return !state || ["created", "exited", "dead"].includes(state) ? [] : [name!];
      });
    },
    async run(input) {
      const id = input.containerId;
      assertZeroSecretSandboxEnv(input.env);
      const hardenedGit = [
        "-c", "safe.directory=*", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
        "-c", "core.excludesFile=/dev/null", "-c", "core.autocrlf=false", "-c", "core.symlinks=true",
        "-c", "gc.auto=0", "--literal-pathspecs", "-C", opts.repoRoot,
      ];
      const tryResolve = async (spec: string): Promise<string | null> => {
        const r = await exec("git", [...hardenedGit, "rev-parse", "--verify", "--quiet", "--end-of-options", spec]);
        return r.code === 0 ? r.stdout.trim() : null;
      };

      let baseSha: string;
      let baseBranch: string | undefined;
      if (opts.remoteSync) {
        // Validate base_ref before hitting the remote so bad inputs fail fast with 400.
        let branchToSync: string;
        if (input.baseRef !== undefined) {
          const rawRef = input.baseRef;
          assertSafeBaseRef(rawRef);
          if (/^HEAD(?:[~^].*)?$/i.test(rawRef)) {
            throw new ToolError(
              "BAD_ARGS",
              `base_ref ${JSON.stringify(rawRef)} is not allowed in remote-sync mode; omit base_ref to use the repo's default branch or pass an explicit branch name`,
              400,
            );
          }
          // Unconditionally refuse >=7-char hex strings (Git's default minimum abbreviated SHA length) so remote
          // tag/PR commits never create a hijack blind spot, while 4..6-char branch names like "2026"/"cafe" stay
          // usable without DoS-prone --disambiguate checks (G5-M2).
          if (/^(?:refs|origin|tags|heads|remotes)\//i.test(rawRef) || /^[0-9a-f]{7,64}$/i.test(rawRef)) {
            throw new ToolError(
              "BAD_ARGS",
              `base_ref ${JSON.stringify(rawRef)} must be an explicit branch name in remote-sync mode (not a SHA, tag, or ref prefix)`,
              400,
            );
          }
          branchToSync = assertSafeBranchName(rawRef);
          if (await tryResolve(`refs/tags/${branchToSync}`)) {
            throw new ToolError(
              "BAD_ARGS",
              `base_ref ${JSON.stringify(branchToSync)} collides with a tag name; pass a branch name only`,
              400,
            );
          }
        } else {
          const sym = await exec("git", [...hardenedGit, "symbolic-ref", "--short", "HEAD"]);
          const checkedOut = sym.code === 0 ? sym.stdout.trim() : "";
          if (!checkedOut) {
            throw new ToolError("BAD_ARGS", "sandbox repo is in detached HEAD; specify an explicit base_ref branch", 400);
          }
          branchToSync = assertSafeBranchName(checkedOut);
        }
        if (!isAllowedBaseBranch(branchToSync, allowedBaseBranches)) {
          throw new ToolError(
            "BASE_BRANCH_NOT_ALLOWED",
            `base_ref ${JSON.stringify(branchToSync)} is not in SANDBOX_ALLOWED_BASE_BRANCHES (${allowedBaseBranches.join(", ")})`,
            403,
          );
        }

        const token = opts.remoteSync.getToken();
        const { env: authEnv, secrets } = gitRemoteAuthEnv(opts.remoteSync.remoteUrl, token, opts.remoteSync.username);
        // Because fetch uses --no-tags, also check remote tags directly so newly created remote tags cannot be
        // hijacked by a same-named remote branch (G2-M1).
        if (input.baseRef !== undefined) {
          const lsTag = await exec(
            "git",
            [...hardenedGit, "ls-remote", "--tags", "--", opts.remoteSync.remoteUrl, `refs/tags/${branchToSync}`],
            { env: authEnv, timeoutMs: 60_000 },
          );
          if (lsTag.timedOut) throw new ToolError("SANDBOX_TIMEOUT", "git ls-remote --tags timed out", 504, true);
          if (lsTag.code !== 0) {
            const msg = summarizeStderr(redactSecrets(lsTag.stderr, secrets), 300);
            throw new ToolError("SANDBOX_HOST_ERROR", `git ls-remote --tags failed (${lsTag.code}): ${msg}`, 502, true);
          }
          if (lsRemoteHasExactRef(lsTag.stdout, `refs/tags/${branchToSync}`)) {
            throw new ToolError(
              "BAD_ARGS",
              `base_ref ${JSON.stringify(branchToSync)} collides with a remote tag name; pass a branch name only`,
              400,
            );
          }
        }
        const fetched = await exec(
          "git",
          [
            ...hardenedGit,
            "fetch", "--prune", "--no-tags", "--no-recurse-submodules",
            "--", opts.remoteSync.remoteUrl, "+refs/heads/*:refs/remotes/origin/*",
          ],
          { env: authEnv, timeoutMs: 120_000 },
        );
        if (fetched.timedOut) throw new ToolError("SANDBOX_TIMEOUT", "git fetch timed out", 504, true);
        if (fetched.code !== 0) {
          const msg = summarizeStderr(redactSecrets(fetched.stderr, secrets), 300);
          throw new ToolError("SANDBOX_HOST_ERROR", `git fetch failed (${fetched.code}): ${msg}`, 502, true);
        }

        // Resolve strictly through refs/remotes/origin/<branch> so local branches, tags, SHAs, or origin/HEAD can never hijack it.
        const resolved = await tryResolve(`refs/remotes/origin/${branchToSync}^{commit}`);
        if (!resolved) {
          throw new ToolError("BAD_ARGS", `remote branch ${JSON.stringify(branchToSync)} not found on origin`, 400);
        }
        baseSha = resolved;
        baseBranch = branchToSync;
      } else {
        if (allowedBaseBranches.length) {
          let localBranch: string;
          if (input.baseRef !== undefined) {
            localBranch = assertSafeBranchName(input.baseRef);
          } else {
            const sym = await exec("git", [...hardenedGit, "symbolic-ref", "--short", "HEAD"]);
            const checkedOut = sym.code === 0 ? sym.stdout.trim() : "";
            if (!checkedOut) {
              throw new ToolError("BAD_ARGS", "sandbox repo is in detached HEAD; specify an explicit base_ref branch", 400);
            }
            localBranch = assertSafeBranchName(checkedOut);
          }
          if (!isAllowedBaseBranch(localBranch, allowedBaseBranches)) {
            throw new ToolError(
              "BASE_BRANCH_NOT_ALLOWED",
              `base_ref ${JSON.stringify(localBranch)} is not in SANDBOX_ALLOWED_BASE_BRANCHES (${allowedBaseBranches.join(", ")})`,
              403,
            );
          }
          const resolved = await tryResolve(`refs/heads/${localBranch}^{commit}`);
          if (!resolved) throw new ToolError("BAD_ARGS", `branch ${JSON.stringify(localBranch)} not found`, 400);
          baseSha = resolved;
          baseBranch = localBranch;
        } else {
          const ref = assertSafeBaseRef(input.baseRef ?? "HEAD");
          baseSha = (await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).stdout.trim();
        }
      }
      await cleanup(id); // leftovers of an earlier launch with the same key
      mkdirSync(scratch, { recursive: true });
      const archive = await git(["archive", "--format=tar", baseSha], { maxBytes: 512 * 1024 * 1024, timeoutMs: 120_000, binary: true });
      const tar = Buffer.concat([rootDirEntry(uid, gid), chownTar(archive.raw, uid, gid)]);
      const env = { ...input.env, ...(input.checks?.length ? { LL_CHECKS: input.checks.join(",") } : {}), HOME: "/tmp" };
      assertZeroSecretSandboxEnv(env);
      await must("docker", [
        "create", "--name", id,
        "--label", "ll.sandbox=1", "--label", `ll.base=${baseSha}`,
        ...(baseBranch ? ["--label", `ll.branch=${baseBranch}`] : []),
        "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
        "--user", user,
        "--memory", opts.memory ?? "2g", "--cpus", opts.cpus ?? "2", "--pids-limit", String(opts.pidsLimit ?? 256),
        "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m",
        "--network", opts.network ?? "none",
        "--mount", "type=volume,dst=/workspace",
        "--workdir", "/workspace",
        ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
        opts.image,
        input.taskPrompt,
      ]);
      try {
        await must("docker", ["cp", "-a", "-", `${id}:/workspace`], { input: tar, timeoutMs: 120_000 });
        await must("docker", ["start", id]);
      } catch (e) {
        // Container never started running: remove the half-baked "created" container and its volume before retrying.
        await cleanup(id);
        throw e;
      }
      return collect(id, input);
    },
    async reattach(containerId, input) {
      const inspect = await exec("docker", ["inspect", "-f", "{{.State.Status}}", containerId]);
      if (inspect.code !== 0) {
        // Only a container that is really gone means "relaunch"; a daemon hiccup must not kill a running sandbox.
        if (!/no such (object|container)/i.test(inspect.stderr))
          throw new ToolError("SANDBOX_HOST_ERROR", `docker inspect ${containerId} failed (${inspect.code}): ${inspect.stderr.slice(0, 300)}`, 502, true);
        await cleanup(containerId);
        return null;
      }
      // "created": the proxy died before or while copying the base commit in, so the container never ran.
      // Discard it and let the runner relaunch cleanly instead of starting it on a partial workspace.
      if (inspect.stdout.trim() === "created") {
        await cleanup(containerId);
        return null;
      }
      return collect(containerId, input);
    },
    async publish(result) {
      if (result.candidateSha && result.candidateSha !== result.baseSha) {
        await git(["update-ref", `refs/ll-sandbox/${result.containerId}`, result.candidateSha]);
      }
    },
    cleanup,
  };
}

// ------------------------------------------------------------------ runner

function toolErrorOf(e: unknown): ToolError {
  return e instanceof ToolError ? e : new ToolError("SANDBOX_ERROR", String((e as Error)?.message ?? e).slice(0, 300), 502);
}
const errJson = (e: ToolError) => ({ code: e.code, message: e.message, status: e.status });

export class SandboxRunner {
  private readonly llmProxyUrl: string;
  private readonly driver: SandboxDriver;
  private readonly clock: () => number;
  private readonly log: (m: string) => void;
  private readonly inflight = new Map<string, Promise<SandboxBlueprintResult>>();
  /** Containers running at once. Default 1: sandboxes share the ll-sandbox bridge (ICC must stay on for the LLM
   * relay), so a single slot is what keeps one sandbox from reaching another. */
  private readonly maxConcurrent: number;
  private readonly activeIds = new Set<string>();
  private readonly waiting: Array<() => void> = [];
  private admitChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly opts: {
      db: ProxyDb;
      llmProxyUrl?: string;
      llmAllowedHosts?: string[];
      driver?: SandboxDriver;
      clock?: () => number;
      log?: (m: string) => void;
      maxConcurrent?: number;
    },
  ) {
    this.maxConcurrent = opts.maxConcurrent ?? 1;
    if (!Number.isSafeInteger(this.maxConcurrent) || this.maxConcurrent < 1)
      throw new Error("SANDBOX_MAX_CONCURRENT must be a positive integer");
    this.llmProxyUrl = assertInferenceOnlyUrl(opts.llmProxyUrl ?? "http://127.0.0.1:3425/v1", opts.llmAllowedHosts);
    this.driver = opts.driver ?? createFixtureSandboxDriver();
    this.clock = opts.clock ?? Date.now;
    this.log = opts.log ?? ((m) => console.error(m));
  }

  async initialize() {
    const active = await this.driver.activeContainers?.() ?? [];
    if (active.length) this.log(`[sandbox] ${active.length} surviving container(s) reserve capacity: ${active.join(", ")}`);
  }

  private async withSlot<T>(containerId: string, fn: () => Promise<T>): Promise<T> {
    if (this.driver.activeContainers) {
      // Serialize admission checks against the daemon so concurrent callers with maxConcurrent >= 2 do not
      // count each other before admission and mutually reject with 429 when an orphan occupies one slot.
      let releaseGate!: () => void;
      const prev = this.admitChain;
      this.admitChain = new Promise<void>((r) => (releaseGate = r));
      await prev;
      try {
        while (this.activeIds.size >= this.maxConcurrent) await new Promise<void>((r) => this.waiting.push(r));
        // Re-read the daemon before each attempt, not just at startup: a prior transient failure may have
        // released its in-memory slot while its container kept running. Never delete that survivor.
        const active = await this.driver.activeContainers();
        const others = new Set([...this.activeIds, ...active]);
        others.delete(containerId);
        if (others.size >= this.maxConcurrent)
          throw new ToolError("SANDBOX_BUSY", "surviving sandbox containers occupy all slots; retry after they finish", 429, true);
        this.activeIds.add(containerId);
      } finally {
        releaseGate();
      }
    } else {
      while (this.activeIds.size >= this.maxConcurrent) await new Promise<void>((r) => this.waiting.push(r));
      this.activeIds.add(containerId);
    }
    try {
      return await fn();
    } finally {
      this.activeIds.delete(containerId);
      this.waiting.shift()?.();
    }
  }

  private async cleanup(containerId: string | null | undefined) {
    if (!containerId || !this.driver.cleanup) return;
    await this.driver.cleanup(containerId).catch((e) => this.log(`[sandbox] cleanup of ${containerId} failed: ${(e as Error).message}`));
  }

  /**
   * At most one container per idempotency key: DONE replays, FAILED replays its error, RUNNING joins the
   * in-process attempt or re-attaches to the container a crashed process left behind (its id was stored
   * before launch). Only when that container is gone is it relaunched, and launch_count says so. The
   * container is removed only after the job's final state is persisted.
   */
  async runBlueprint(input: SandboxBlueprintInput): Promise<SandboxBlueprintResult> {
    assertOwnedPaths([], input.ownedPaths);
    if (input.baseRef !== undefined) assertSafeBaseRef(input.baseRef);
    const db = this.opts.db;
    const pending = this.inflight.get(input.idemKey);
    if (pending) return { ...(await pending), reattached: true };
    const existing = db.getSandboxJob(input.idemKey);
    if (existing?.status === "DONE" && existing.result_json) {
      await this.cleanup(existing.container_id); // a crash may have hit between DONE and cleanup
      const cached = JSON.parse(existing.result_json) as SandboxDriverResult;
      return { ...cached, reattached: true, launchCount: existing.launch_count };
    }
    if (existing?.status === "FAILED") {
      await this.cleanup(existing.container_id);
      const err = existing.result_json ? JSON.parse(existing.result_json) : {};
      throw new ToolError(err.code ?? "SANDBOX_FAILED", err.message ?? "sandbox job failed", err.status ?? 502);
    }

    const env = { LLM_BASE_URL: this.llmProxyUrl, TASK_ID: input.taskId };
    assertZeroSecretSandboxEnv(env);
    const containerId: string = existing?.container_id ?? sandboxContainerId(input.idemKey);
    const runInput: SandboxRunInput = { ...input, containerId, llmProxyUrl: this.llmProxyUrl, env };
    const recovering = existing?.status === "RUNNING";

    const work = (async (): Promise<SandboxBlueprintResult> => {
      let res: SandboxDriverResult | null = null;
      try {
        let reattached = false;
        res = await this.withSlot(containerId, async () => {
          // Persist the container id only once a slot is admitted, so a 429 SANDBOX_BUSY rejection neither
          // leaves an orphan RUNNING row nor inflates launchCount when the job actually starts later.
          if (!recovering) db.insertSandboxJob({ idemKey: input.idemKey, taskId: input.taskId, containerId, startedAt: this.clock() });
          const again = recovering && this.driver.reattach ? await this.driver.reattach(containerId, runInput) : null;
          reattached = !!again;
          if (again) return again;
          if (recovering) db.relaunchSandboxJob(input.idemKey, this.clock());
          return this.driver.run(runInput);
        });
        const checks = { summary: res.checksSummary, rounds: res.rounds };
        try {
          checkedRounds(res.rounds);
        } catch (e) {
          db.finishSandboxJob(input.idemKey, { status: "FAILED", containerId: res.containerId, changedFiles: res.changedFiles, checks, result: errJson(toolErrorOf(e)), finishedAt: this.clock() });
          throw e;
        }
        assertOwnedPaths(res.changedFiles, input.ownedPaths);
        await this.driver.publish?.(res);
        db.finishSandboxJob(input.idemKey, {
          status: "DONE",
          containerId: res.containerId,
          candidateSha: res.candidateSha,
          changedFiles: res.changedFiles,
          checks,
          result: res,
          finishedAt: this.clock(),
        });
        return { ...res, reattached, launchCount: db.getSandboxJob(input.idemKey)!.launch_count };
      } catch (e) {
        const te = toolErrorOf(e);
        if (!te.retryable) db.failRunningSandboxJob(input.idemKey, errJson(te), this.clock());
        throw te;
      } finally {
        this.inflight.delete(input.idemKey);
        const cur = db.getSandboxJob(input.idemKey);
        if (cur && cur.status !== "RUNNING") await this.cleanup(containerId);
      }
    })();

    this.inflight.set(input.idemKey, work);
    return work;
  }
}
