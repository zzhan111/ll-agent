import {
  assertSafeBranchName,
  defaultExec,
  deriveGiteeGitUrl,
  gitRemoteAuthEnv,
  redactSecrets,
  type ExecFn,
} from "./sandbox.js";
import { ToolError } from "./vault.js";
import type { ProxyDb } from "./world.js";

export interface GiteeAdapter {
  listPullRequests(o: { branch?: string; token?: string; world: ProxyDb }): Promise<{ prs: any[] }>;
  createPullRequest(o: {
    title: string;
    branch: string;
    base?: string;
    body?: string;
    diff?: string;
    candidateSha?: string;
    idemKey: string;
    now: number;
    token: string;
    world: ProxyDb;
  }): Promise<{ number: number; url: string; candidateSha?: string; headSha?: string; headShaMatches?: boolean }>;
  mergePullRequest(o: {
    prNumber: number;
    candidateSha: string;
    mergeMethod?: string;
    idemKey: string;
    now: number;
    token: string;
    world: ProxyDb;
  }): Promise<{ merged: boolean; prNumber: number; candidateSha: string }>;
}

export function createFixtureGiteeAdapter(): GiteeAdapter {
  return {
    async listPullRequests({ branch, world }) {
      const prs = world.world().filter((e: any) => e.system === "git" && e.kind === "pull_request" && (!branch || e.payload.branch === branch));
      return {
        prs: prs.map((e: any) => ({
          number: e.payload.number,
          title: e.payload.title,
          branch: e.payload.branch,
          url: e.payload.url,
          headSha: e.payload.headSha ?? e.payload.candidateSha,
          candidateSha: e.payload.candidateSha,
        })),
      };
    },
    async createPullRequest({ title, branch, body, diff, candidateSha, idemKey, now, world }) {
      const n = world.db.prepare("SELECT COUNT(*) n FROM world_effects WHERE system='git' AND kind='pull_request'").get() as any;
      const number = 100 + n.n + 1;
      const r = world.record(
        idemKey,
        "git",
        "pull_request",
        {
          number,
          title,
          branch,
          body: body ?? "",
          diff: diff ?? "",
          ...(candidateSha ? { candidateSha } : {}),
          url: `https://gitee.example.internal/acme/shop/pulls/${number}`,
        },
        now,
      );
      return { number: r.payload.number, url: r.payload.url, ...(candidateSha ? { candidateSha } : {}) };
    },
    async mergePullRequest({ prNumber, candidateSha, idemKey, now, world }) {
      const pr = world
        .world()
        .find((e: any) => e.system === "git" && e.kind === "pull_request" && Number(e.payload.number) === Number(prNumber));
      if (!pr) throw new ToolError("NOT_FOUND", `no such PR #${prNumber}`, 404);
      const merged = world
        .world()
        .some((e: any) => e.system === "git" && e.kind === "merge" && Number(e.payload.prNumber) === Number(prNumber) && e.idem_key !== idemKey);
      if (merged) throw new ToolError("PR_NOT_OPEN", `PR #${prNumber} is already merged`, 409);
      if (!pr.payload.candidateSha || pr.payload.candidateSha !== candidateSha) {
        throw new ToolError(
          "HEAD_SHA_MISMATCH",
          `PR #${prNumber} head sha ${pr.payload.candidateSha} != approved ${candidateSha}`,
          409,
        );
      }
      world.record(idemKey, "git", "merge", { prNumber, candidateSha }, now);
      return { merged: true, prNumber, candidateSha };
    },
  };
}

export interface LiveGiteeOptions {
  owner: string;
  repo: string;
  apiBase?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Local git checkout holding sandbox candidate commits. When set, createPullRequest pushes candidateSha before calling Gitee. */
  repoRoot?: string;
  /** Override git HTTPS remote URL (defaults to <apiBase origin>/<owner>/<repo>.git). */
  remoteUrl?: string;
  /** Username paired with GIT_TOKEN for HTTP Basic git auth (defaults to "oauth2"). */
  gitUsername?: string;
  /** Optional command executor (defaults to defaultExec). */
  exec?: ExecFn;
  /**
   * When true, after human approval of git_merge_pr (and after verifying state=open and head.sha === candidateSha),
   * proxy calls POST /pulls/:n/review and POST /pulls/:n/test (with {"force":false}) before PUT /merge.
   * Defaults to false so Gitee's native review/test gate is not bypassed unless explicitly opted in.
   */
  autoApprovePr?: boolean;
}

async function readGiteeError(res: Response, token?: string): Promise<string> {
  const raw = await res.text().catch(() => "");
  let detail = "";
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as any;
      detail = String(parsed?.message ?? parsed?.error ?? "").trim();
    } catch {
      detail = raw.trim();
    }
  }
  const clean = token ? redactSecrets(detail, [token]) : detail;
  return clean.slice(0, 300);
}

const formatGiteeError = (action: string, status: number, reason: string) =>
  `${action} failed (${status})${reason ? `: ${reason}` : ""}`;

export function createLiveGiteeAdapter(opts: LiveGiteeOptions): GiteeAdapter {
  const apiBase = (opts.apiBase ?? "https://gitee.com/api/v5").replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const exec = opts.exec ?? defaultExec;
  const repoUrl = `${apiBase}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}`;
  const gitRemoteUrl = opts.remoteUrl ?? deriveGiteeGitUrl(opts.owner, opts.repo, apiBase);
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const call = (url: string, init: RequestInit = {}) => doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });

  async function pushCandidate(candidateSha: string, branch: string, token: string): Promise<void> {
    if (!opts.repoRoot) return;
    if (!/^[0-9a-f]{7,64}$/i.test(candidateSha)) {
      throw new ToolError("BAD_ARGS", `invalid candidateSha for git push: ${JSON.stringify(candidateSha)}`, 400);
    }
    const baseGit = [
      "-c", "safe.directory=*", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "-c", "core.excludesFile=/dev/null", "-c", "core.autocrlf=false",
      "-C", opts.repoRoot,
    ];
    const resolved = await exec("git", [...baseGit, "rev-parse", "--verify", "--quiet", "--end-of-options", `${candidateSha}^{commit}`]);
    if (resolved.code !== 0) {
      throw new ToolError("CANDIDATE_NOT_FOUND", `candidate commit ${candidateSha} not found in local sandbox repo`, 400);
    }
    const fullSha = resolved.stdout.trim();
    const { env: authEnv, secrets } = gitRemoteAuthEnv(gitRemoteUrl, token, opts.gitUsername);
    const pushed = await exec("git", [...baseGit, "push", "--", gitRemoteUrl, `${fullSha}:refs/heads/${branch}`], {
      env: authEnv,
      timeoutMs: 120_000,
    });
    if (pushed.timedOut) {
      throw new ToolError("GIT_PUSH_FAILED", `git push to ${branch} timed out`, 504);
    }
    if (pushed.code !== 0) {
      const msg = redactSecrets(pushed.stderr.slice(0, 300), secrets);
      if (/non-fast-forward|fetch first|rejected|protected branch|cannot lock ref/i.test(msg)) {
        throw new ToolError("GIT_PUSH_REJECTED", `git push to ${branch} rejected: ${msg}`, 409);
      }
      throw new ToolError("GIT_PUSH_FAILED", `git push to ${branch} failed (${pushed.code}): ${msg}`, 502);
    }
  }

  function formatPrResult(data: any, candidateSha?: string) {
    const number = Number(data.number);
    const url = String(data.html_url ?? `https://gitee.com/${opts.owner}/${opts.repo}/pulls/${number}`);
    // Report the remote head as is; never paper over it with the approved SHA (the merge gate compares them).
    const headSha = typeof data.head?.sha === "string" ? data.head.sha : undefined;
    const headShaMatches = !candidateSha || (!!headSha && headSha === candidateSha);
    return { number, url, ...(candidateSha ? { candidateSha } : {}), ...(headSha ? { headSha } : {}), headShaMatches };
  }

  return {
    async listPullRequests({ branch, token }) {
      const q = new URLSearchParams({ state: "open" });
      if (branch) q.set("head", branch);
      const r = await call(`${repoUrl}/pulls?${q.toString()}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      if (!r.ok) {
        const reason = await readGiteeError(r, token);
        throw new ToolError("GITEE_ERROR", formatGiteeError("gitee list PRs", r.status, reason), 502);
      }
      const list = (await r.json()) as any[];
      return {
        prs: list.map((p) => ({
          number: p.number,
          title: p.title,
          branch: p.head?.ref ?? p.head?.label,
          url: p.html_url,
          headSha: p.head?.sha,
          candidateSha: p.head?.sha,
        })),
      };
    },
    async createPullRequest({ title, branch, base, body, candidateSha, idemKey, now, token, world }) {
      const safeBranch = assertSafeBranchName(branch);
      const baseName = assertSafeBranchName(base ?? "master");
      if (safeBranch === baseName) {
        throw new ToolError("BAD_ARGS", `PR head branch must differ from base branch (${baseName})`, 400);
      }
      if (candidateSha && opts.repoRoot) {
        await pushCandidate(candidateSha, safeBranch, token);
      }
      const r = await call(`${repoUrl}/pulls`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          title,
          head: safeBranch,
          base: baseName,
          body: body ?? "",
        }),
      });
      if (!r.ok) {
        const reason = await readGiteeError(r, token);
        // Gitee returns 400 when an open PR with the same head/base already exists: look it up so retries recover
        // even if the proxy's idempotency record was lost.
        if (r.status === 400 || r.status === 422) {
          const q = new URLSearchParams({ state: "open", head: safeBranch, base: baseName });
          const lookup = await call(`${repoUrl}/pulls?${q.toString()}`, {
            headers: { authorization: `Bearer ${token}` },
          }).catch(() => null);
          if (lookup?.ok) {
            const list = (await lookup.json().catch(() => [])) as any[];
            const existing = Array.isArray(list)
              ? list.find(
                  (p) =>
                    (!p?.state || p.state === "open") &&
                    (p?.head?.ref === safeBranch || p?.head?.label === safeBranch || p?.head?.label === `${opts.owner}:${safeBranch}`) &&
                    (!p?.base?.ref || p.base.ref === baseName),
                )
              : undefined;
            if (existing) {
              const result = formatPrResult(existing, candidateSha);
              world.record(idemKey, "git", "pull_request", { title, branch: safeBranch, ...result }, now);
              return result;
            }
          }
        }
        throw new ToolError(
          "GITEE_ERROR",
          formatGiteeError("gitee create PR", r.status, reason),
          r.status >= 400 && r.status < 500 ? r.status : 502,
        );
      }
      const data = (await r.json().catch(() => ({}))) as any;
      const result = formatPrResult(data, candidateSha);
      world.record(idemKey, "git", "pull_request", { title, branch: safeBranch, ...result }, now);
      return result;
    },
    async mergePullRequest({ prNumber, candidateSha, mergeMethod, idemKey, now, token, world }) {
      const prPath = `${repoUrl}/pulls/${encodeURIComponent(String(prNumber))}`;
      const getRes = await call(prPath, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!getRes.ok) {
        const reason = await readGiteeError(getRes, token);
        throw new ToolError("GITEE_ERROR", formatGiteeError(`gitee get PR #${prNumber}`, getRes.status, reason), getRes.status === 404 ? 404 : 502);
      }
      const pr = (await getRes.json().catch(() => ({}))) as any;
      if (pr.state !== "open") throw new ToolError("PR_NOT_OPEN", `PR #${prNumber} is ${String(pr.state)}, not open`, 409);
      const currentHead = pr.head?.sha;
      if (!currentHead || currentHead !== candidateSha) {
        throw new ToolError(
          "HEAD_SHA_MISMATCH",
          `PR #${prNumber} head sha ${String(currentHead)} != approved ${candidateSha}`,
          409,
        );
      }
      if (opts.autoApprovePr) {
        const authJson = { "content-type": "application/json", authorization: `Bearer ${token}` };
        if (pr.assignees_number !== 0) {
          const revRes = await call(`${prPath}/review`, { method: "POST", headers: authJson, body: JSON.stringify({ force: false }) });
          if (!revRes.ok) {
            const reason = await readGiteeError(revRes, token);
            throw new ToolError(
              "GITEE_ERROR",
              formatGiteeError(`gitee review PR #${prNumber}`, revRes.status, reason),
              revRes.status >= 400 && revRes.status < 500 ? revRes.status : 502,
            );
          }
        }
        if (pr.testers_number !== 0) {
          const testRes = await call(`${prPath}/test`, { method: "POST", headers: authJson, body: JSON.stringify({ force: false }) });
          if (!testRes.ok) {
            const reason = await readGiteeError(testRes, token);
            throw new ToolError(
              "GITEE_ERROR",
              formatGiteeError(`gitee test PR #${prNumber}`, testRes.status, reason),
              testRes.status >= 400 && testRes.status < 500 ? testRes.status : 502,
            );
          }
        }
      }
      const mergeRes = await call(`${prPath}/merge`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ merge_method: mergeMethod ?? "merge" }),
      });
      if (!mergeRes.ok) {
        const reason = await readGiteeError(mergeRes, token);
        throw new ToolError(
          "GITEE_ERROR",
          formatGiteeError(`gitee merge PR #${prNumber}`, mergeRes.status, reason),
          mergeRes.status >= 400 && mergeRes.status < 500 ? mergeRes.status : 502,
        );
      }
      world.record(idemKey, "git", "merge", { prNumber, candidateSha }, now);
      return { merged: true, prNumber, candidateSha };
    },
  };
}
