import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { ToolError } from "./vault.js";
import type { ProxyDb } from "./world.js";

export const MAX_LOCAL_CHECK_ROUNDS = 2;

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
  "docs/invariants.json",
  ".dependency-cruiser.cjs",
];

const FORBIDDEN_SANDBOX_ENV_RE =
  /^(GIT_TOKEN|GITEE_|APPROVAL_SECRET|ADMIN_TOKEN|INTERNAL_TOKEN|CONSOLE_TOKEN|DINGTALK_|WECOM_|ERP_|SENTRY_|VAULT_|HOST_TOKEN|LLM_API_KEY|OPENAI_)|(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)$/i;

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
  if (CONTROL_PLANE_HOSTS.has(u.hostname.toLowerCase())) {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", `sandbox may not reach control-plane host: ${u.hostname}`, 400);
  }
  if (allowedHosts?.length && !allowedHosts.includes(u.host)) {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", `LLM proxy host not in allowlist: ${u.host}`, 400);
  }
  return `${u.origin}/${segs.join("/")}`;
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
  changedFiles: string[];
  diffSummary: string;
  checksSummary: string;
  rounds: number;
}

export interface SandboxDriver {
  run(input: SandboxRunInput): Promise<SandboxDriverResult>;
  /** Collect the result of a container a previous (crashed) attempt started; null when it no longer exists. */
  reattach?(containerId: string, input: SandboxRunInput): Promise<SandboxDriverResult | null>;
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

// ------------------------------------------------------------------ docker driver

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type ExecFn = (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;

/** Child processes get a minimal environment: the proxy's secrets never reach docker or git. */
export function minimalExecEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "LANG"]) if (env[k]) out[k] = env[k]!;
  return out;
}

export const defaultExec: ExecFn = (cmd, args, opts = {}) =>
  new Promise((resolvePromise, reject) => {
    execFile(
      cmd,
      args,
      { cwd: opts.cwd, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 16 * 1024 * 1024, env: minimalExecEnv(), encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err && typeof (err as any).code !== "number") return reject(err);
        resolvePromise({ code: err ? Number((err as any).code) : 0, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

export interface DockerSandboxOptions {
  image: string;
  /** Host git checkout the sandbox branches from. Never mounted into a container. */
  repoRoot: string;
  /** Directory for per-job isolated git worktrees (one per container). */
  worktreeRoot: string;
  network?: string;
  user?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  timeoutMs?: number;
  exec?: ExecFn;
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

/**
 * Each job gets its own detached `git worktree`; only that worktree is mounted (rw) into the container.
 * After the container exits the host — not the container — decides what changed (`git status` on the
 * worktree, with the git dir passed explicitly so a rewritten `.git` file cannot redirect it), refuses
 * symlinks and anything outside owned_paths, then commits the result. The container's own claims about
 * changed files or SHAs are ignored. Failed jobs discard the worktree; the main checkout is never touched.
 */
export function createDockerSandboxDriver(opts: DockerSandboxOptions): SandboxDriver {
  const exec = opts.exec ?? defaultExec;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const repoRoot = resolve(opts.repoRoot);
  const worktreeRoot = resolve(opts.worktreeRoot);
  const wtDir = (id: string) => join(worktreeRoot, id);

  const must = async (cmd: string, args: string[], o?: { cwd?: string; timeoutMs?: number }) => {
    const r = await exec(cmd, args, o);
    if (r.code !== 0) throw new ToolError("SANDBOX_HOST_ERROR", `${cmd} ${args[0]} failed (${r.code}): ${r.stderr.slice(0, 200)}`, 502);
    return r.stdout;
  };

  async function adminDirOf(id: string): Promise<string> {
    const common = (await must("git", ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    return join(common, "worktrees", id);
  }

  async function discard(id: string) {
    await exec("docker", ["rm", "-f", id]).catch(() => null);
    await exec("git", ["-C", repoRoot, "worktree", "remove", "--force", wtDir(id)]).catch(() => null);
    rmSync(wtDir(id), { recursive: true, force: true });
    await exec("git", ["-C", repoRoot, "worktree", "prune"]).catch(() => null);
  }

  async function collect(id: string, input: SandboxRunInput): Promise<SandboxDriverResult> {
    const wt = wtDir(id);
    const waited = await exec("docker", ["wait", id], { timeoutMs });
    if (waited.code !== 0) {
      await exec("docker", ["kill", id]).catch(() => null);
      throw new ToolError("SANDBOX_TIMEOUT", `sandbox container ${id} did not finish`, 504);
    }
    const exitCode = Number(waited.stdout.trim());
    const logs = await must("docker", ["logs", id]);
    if (exitCode !== 0) throw new ToolError("SANDBOX_FAILED", `sandbox exited with code ${exitCode}`, 502);
    const report = parseContainerReport(logs);

    // The worktree's `.git` must still be the gitfile git wrote; host git never reads it anyway.
    const adminDir = await adminDirOf(id);
    const gitFile = join(wt, ".git");
    const st = existsSync(gitFile) ? lstatSync(gitFile) : null;
    if (!st?.isFile() || readFileSync(gitFile, "utf8").trim() !== `gitdir: ${adminDir}`) {
      throw new ToolError("OWNED_PATHS_VIOLATION", "sandbox tampered with the worktree .git file", 403);
    }
    const git = (...a: string[]) =>
      must("git", ["--git-dir", adminDir, "--work-tree", wt, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...a], { cwd: wt });

    const status = await git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignored=no");
    const changedFiles = status.split("\0").filter(Boolean).map((e) => e.slice(3));
    assertOwnedPaths(changedFiles, input.ownedPaths);
    const realRoot = realpathSync(wt);
    for (const f of changedFiles) {
      const full = join(wt, f);
      if (!existsSync(dirname(full))) continue; // deleted together with its directory
      const parent = realpathSync(dirname(full));
      if (parent !== realRoot && !parent.startsWith(realRoot + sep)) {
        throw new ToolError("OWNED_PATHS_VIOLATION", `path escapes the worktree: ${f}`, 403);
      }
      let lst: ReturnType<typeof lstatSync> | null = null;
      try {
        lst = lstatSync(full);
      } catch {
        lst = null; // deletion
      }
      if (lst && !lst.isFile()) throw new ToolError("OWNED_PATHS_VIOLATION", `only regular files may change (symlink or special file): ${f}`, 403);
    }

    let candidateSha = (await git("rev-parse", "HEAD")).trim();
    let diffSummary = "no changes";
    if (changedFiles.length) {
      await git("add", "-A", "--", ...changedFiles);
      await git("-c", "user.name=ll-sandbox", "-c", "user.email=sandbox@ll-agent.invalid", "commit", "-q", "--no-verify", "-m", `sandbox ${input.taskId} (${id})`);
      candidateSha = (await git("rev-parse", "HEAD")).trim();
      diffSummary = (await git("diff", "--shortstat", "HEAD~1", "HEAD")).trim();
      await must("git", ["-C", repoRoot, "update-ref", `refs/ll-sandbox/${id}`, candidateSha]);
    }
    await discard(id);
    return {
      containerId: id,
      candidateSha,
      changedFiles,
      diffSummary,
      checksSummary: String(report.checksSummary ?? "unknown"),
      rounds: Number(report.rounds ?? 1),
    };
  }

  return {
    async run(input) {
      const id = input.containerId;
      assertZeroSecretSandboxEnv(input.env);
      await discard(id); // leftovers of an earlier launch with the same key
      await must("git", ["-C", repoRoot, "worktree", "add", "--detach", wtDir(id), input.baseRef ?? "HEAD"]);
      try {
        const envArgs = Object.entries(input.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
        await must("docker", [
          "run", "-d", "--name", id,
          "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
          "--user", opts.user ?? "1000:1000",
          "--memory", opts.memory ?? "2g", "--cpus", opts.cpus ?? "2", "--pids-limit", String(opts.pidsLimit ?? 256),
          "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m",
          "--network", opts.network ?? "none",
          ...envArgs,
          "-v", `${wtDir(id)}:/workspace:rw`,
          opts.image,
          input.taskPrompt,
        ]);
        return await collect(id, input);
      } catch (e) {
        await discard(id);
        throw e;
      }
    },
    async reattach(containerId, input) {
      const inspect = await exec("docker", ["inspect", "-f", "{{.State.Status}}", containerId]);
      if (inspect.code !== 0 || !existsSync(wtDir(containerId))) {
        await discard(containerId);
        return null;
      }
      try {
        return await collect(containerId, input);
      } catch (e) {
        await discard(containerId);
        throw e;
      }
    },
  };
}

// ------------------------------------------------------------------ runner

function toolErrorOf(e: unknown): { code: string; message: string; status: number } {
  return e instanceof ToolError
    ? { code: e.code, message: e.message, status: e.status }
    : { code: "SANDBOX_ERROR", message: String((e as Error)?.message ?? e), status: 502 };
}

export class SandboxRunner {
  private readonly llmProxyUrl: string;
  private readonly driver: SandboxDriver;
  private readonly clock: () => number;
  private readonly inflight = new Map<string, Promise<SandboxBlueprintResult>>();

  constructor(
    private readonly opts: {
      db: ProxyDb;
      llmProxyUrl?: string;
      llmAllowedHosts?: string[];
      driver?: SandboxDriver;
      clock?: () => number;
    },
  ) {
    this.llmProxyUrl = assertInferenceOnlyUrl(opts.llmProxyUrl ?? "http://127.0.0.1:8080/v1", opts.llmAllowedHosts);
    this.driver = opts.driver ?? createFixtureSandboxDriver();
    this.clock = opts.clock ?? Date.now;
  }

  /**
   * At most one container per idempotency key: DONE replays, FAILED replays its error, RUNNING joins the
   * in-process attempt or re-attaches to the container a crashed process left behind (its id was stored
   * before launch). Only when that container is gone is it relaunched, and launch_count says so.
   */
  async runBlueprint(input: SandboxBlueprintInput): Promise<SandboxBlueprintResult> {
    assertOwnedPaths([], input.ownedPaths);
    const db = this.opts.db;
    const pending = this.inflight.get(input.idemKey);
    if (pending) return { ...(await pending), reattached: true };
    const existing = db.getSandboxJob(input.idemKey);
    if (existing?.status === "DONE" && existing.result_json) {
      const cached = JSON.parse(existing.result_json) as SandboxDriverResult;
      return { ...cached, reattached: true, launchCount: existing.launch_count };
    }
    if (existing?.status === "FAILED") {
      const err = existing.result_json ? JSON.parse(existing.result_json) : {};
      throw new ToolError(err.code ?? "SANDBOX_FAILED", err.message ?? "sandbox job failed", err.status ?? 502);
    }

    const env = { LLM_BASE_URL: this.llmProxyUrl, TASK_ID: input.taskId };
    assertZeroSecretSandboxEnv(env);
    const containerId: string = existing?.container_id ?? sandboxContainerId(input.idemKey);
    const runInput: SandboxRunInput = { ...input, containerId, llmProxyUrl: this.llmProxyUrl, env };
    const recovering = existing?.status === "RUNNING";
    if (!recovering) db.insertSandboxJob({ idemKey: input.idemKey, taskId: input.taskId, containerId, startedAt: this.clock() });

    const work = (async (): Promise<SandboxBlueprintResult> => {
      try {
        let res: SandboxDriverResult | null = null;
        if (recovering && this.driver.reattach) res = await this.driver.reattach(containerId, runInput);
        const reattached = !!res;
        if (!res) {
          if (recovering) db.relaunchSandboxJob(input.idemKey, this.clock());
          res = await this.driver.run(runInput);
        }
        const checks = { summary: res.checksSummary, rounds: res.rounds };
        if (!(res.rounds <= MAX_LOCAL_CHECK_ROUNDS)) {
          const err = new ToolError("CHECK_FUSE_TRIPPED", `local checks exceeded ${MAX_LOCAL_CHECK_ROUNDS} rounds`, 429);
          db.finishSandboxJob(input.idemKey, { status: "FAILED", containerId: res.containerId, changedFiles: res.changedFiles, checks, result: toolErrorOf(err), finishedAt: this.clock() });
          throw err;
        }
        assertOwnedPaths(res.changedFiles, input.ownedPaths);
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
        db.failRunningSandboxJob(input.idemKey, toolErrorOf(e), this.clock());
        throw e;
      } finally {
        this.inflight.delete(input.idemKey);
      }
    })();

    this.inflight.set(input.idemKey, work);
    return work;
  }
}
