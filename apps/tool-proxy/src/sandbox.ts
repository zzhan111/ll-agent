import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ToolError } from "./vault.js";
import type { ProxyDb } from "./world.js";

const execFileAsync = promisify(execFile);

export const MAX_LOCAL_CHECK_ROUNDS = 2;

export const PROTECTED_PATH_PATTERNS = [
  ".github/**",
  ".gitlab-ci.yml",
  ".gitee/**",
  "Dockerfile*",
  "docker-compose*.yml",
  "docs/invariants.json",
  ".dependency-cruiser.cjs",
  ".env*",
];

const FORBIDDEN_SANDBOX_ENV_RE = /^(GIT_TOKEN|APPROVAL_SECRET|ADMIN_TOKEN|DINGTALK_|WECOM_|ERP_API_KEY|SENTRY_|VAULT_|HOST_TOKEN)/i;

function globToRegex(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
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
  return new RegExp(re);
}

export function assertOwnedPaths(changedFiles: string[], ownedPaths: string[]): void {
  if (!Array.isArray(ownedPaths) || ownedPaths.length === 0) {
    throw new ToolError("OWNED_PATHS_REQUIRED", "owned_paths must be a non-empty list", 400);
  }
  const protectedRegexes = PROTECTED_PATH_PATTERNS.map(globToRegex);
  const ownedRegexes = ownedPaths.map(globToRegex);
  for (const rawFile of changedFiles) {
    const file = String(rawFile).replace(/\\/g, "/");
    if (!file || file.startsWith("/") || file.split("/").includes("..")) {
      throw new ToolError("OWNED_PATHS_VIOLATION", `unsafe path rejected: ${rawFile}`, 403);
    }
    if (protectedRegexes.some((rx) => rx.test(file))) {
      throw new ToolError("OWNED_PATHS_VIOLATION", `protected path cannot be modified by sandbox: ${file}`, 403);
    }
    if (!ownedRegexes.some((rx) => rx.test(file))) {
      throw new ToolError("OWNED_PATHS_VIOLATION", `path outside owned_paths: ${file}`, 403);
    }
  }
}

export function assertInferenceOnlyUrl(rawUrl: string): string {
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
  if (/(\/mcp|\/admin|\/internal|\/api\/console)/i.test(u.pathname)) {
    throw new ToolError("UNSAFE_LLM_PROXY_URL", `sandbox may not reach control/MCP path: ${u.pathname}`, 400);
  }
  return rawUrl.replace(/\/+$/, "");
}

export function assertZeroSecretSandboxEnv(env: Record<string, string>): void {
  for (const k of Object.keys(env)) {
    if (env[k] && FORBIDDEN_SANDBOX_ENV_RE.test(k)) {
      throw new ToolError("SANDBOX_SECRET_LEAK", `forbidden secret in sandbox env: ${k}`, 500);
    }
  }
}

export interface SandboxBlueprintInput {
  taskId: string;
  idemKey: string;
  taskPrompt: string;
  ownedPaths: string[];
  baseRef?: string;
  checks?: string[];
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
  run(input: SandboxBlueprintInput & { llmProxyUrl: string; env: Record<string, string> }): Promise<SandboxDriverResult>;
  reattach?(containerId: string): Promise<SandboxDriverResult | null>;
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
        containerId: `fixture-${sha.slice(0, 8)}`,
        candidateSha: sha,
        changedFiles: [sampleFile],
        diffSummary: `1 file changed (${sampleFile})`,
        checksSummary: (input.checks?.length ? input.checks : ["typecheck", "check:arch", "test"]).join(" ✔, ") + " ✔",
        rounds: 1,
      };
    },
  };
}

export function createDockerSandboxDriver(opts: {
  image: string;
  workspaceRoot: string;
  network?: string;
}): SandboxDriver {
  return {
    async run(input) {
      const containerName = `ll-sb-${createHash("sha256").update(input.idemKey).digest("hex").slice(0, 12)}`;
      const args = [
        "run",
        "--rm",
        "--name",
        containerName,
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--network",
        opts.network ?? "none",
        "-e",
        `LLM_BASE_URL=${input.llmProxyUrl}`,
        "-e",
        `TASK_ID=${input.taskId}`,
        "-v",
        `${opts.workspaceRoot}:/workspace:rw`,
        opts.image,
        input.taskPrompt,
      ];
      const { stdout } = await execFileAsync("docker", args, { timeout: 300_000 });
      const parsed = JSON.parse(stdout.trim() || "{}") as Partial<SandboxDriverResult>;
      return {
        containerId: parsed.containerId ?? containerName,
        candidateSha: String(parsed.candidateSha ?? ""),
        changedFiles: Array.isArray(parsed.changedFiles) ? parsed.changedFiles.map(String) : [],
        diffSummary: String(parsed.diffSummary ?? ""),
        checksSummary: String(parsed.checksSummary ?? "ok"),
        rounds: Number(parsed.rounds ?? 1),
      };
    },
    async reattach(containerId) {
      const { stdout } = await execFileAsync("docker", ["wait", containerId], { timeout: 300_000 });
      if (!stdout) return null;
      return null;
    },
  };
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
      driver?: SandboxDriver;
      clock?: () => number;
    },
  ) {
    this.llmProxyUrl = assertInferenceOnlyUrl(opts.llmProxyUrl ?? "http://127.0.0.1:8080/v1");
    this.driver = opts.driver ?? createFixtureSandboxDriver();
    this.clock = opts.clock ?? Date.now;
  }

  async runBlueprint(input: SandboxBlueprintInput): Promise<SandboxBlueprintResult> {
    assertOwnedPaths([], input.ownedPaths);
    const existing = this.opts.db.getSandboxJob(input.idemKey);
    if (existing?.status === "DONE" && existing.result_json) {
      const cached = JSON.parse(existing.result_json) as SandboxDriverResult;
      return { ...cached, reattached: true, launchCount: existing.launch_count };
    }
    if (existing?.status === "RUNNING") {
      const pending = this.inflight.get(input.idemKey);
      if (pending) {
        const res = await pending;
        return { ...res, reattached: true, launchCount: existing.launch_count };
      }
      if (this.driver.reattach && existing.container_id) {
        const reattached = await this.driver.reattach(existing.container_id);
        if (reattached) {
          assertOwnedPaths(reattached.changedFiles, input.ownedPaths);
          this.opts.db.finishSandboxJob(input.idemKey, {
            status: "DONE",
            containerId: reattached.containerId,
            candidateSha: reattached.candidateSha,
            changedFiles: reattached.changedFiles,
            checks: { summary: reattached.checksSummary, rounds: reattached.rounds },
            result: reattached,
            finishedAt: this.clock(),
          });
          return { ...reattached, reattached: true, launchCount: existing.launch_count };
        }
      }
    }

    const sandboxEnv = { LLM_BASE_URL: this.llmProxyUrl, TASK_ID: input.taskId };
    assertZeroSecretSandboxEnv(sandboxEnv);

    this.opts.db.insertSandboxJob({
      idemKey: input.idemKey,
      taskId: input.taskId,
      startedAt: this.clock(),
    });

    const work = (async (): Promise<SandboxBlueprintResult> => {
      try {
        const res = await this.driver.run({ ...input, llmProxyUrl: this.llmProxyUrl, env: sandboxEnv });
        if (res.rounds > MAX_LOCAL_CHECK_ROUNDS) {
          this.opts.db.finishSandboxJob(input.idemKey, {
            status: "FAILED",
            containerId: res.containerId,
            checks: { summary: res.checksSummary, rounds: res.rounds },
            finishedAt: this.clock(),
          });
          throw new ToolError("CHECK_FUSE_TRIPPED", `local checks exceeded ${MAX_LOCAL_CHECK_ROUNDS} rounds`, 429);
        }
        assertOwnedPaths(res.changedFiles, input.ownedPaths);
        this.opts.db.finishSandboxJob(input.idemKey, {
          status: "DONE",
          containerId: res.containerId,
          candidateSha: res.candidateSha,
          changedFiles: res.changedFiles,
          checks: { summary: res.checksSummary, rounds: res.rounds },
          result: res,
          finishedAt: this.clock(),
        });
        return { ...res, reattached: false, launchCount: 1 };
      } catch (e) {
        this.opts.db.finishSandboxJob(input.idemKey, {
          status: "FAILED",
          finishedAt: this.clock(),
        });
        throw e;
      } finally {
        this.inflight.delete(input.idemKey);
      }
    })();

    this.inflight.set(input.idemKey, work);
    return work;
  }
}
