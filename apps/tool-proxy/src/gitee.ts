import {
  assertSafeBranchName,
  assertSafeBranchPrefix,
  defaultExec,
  deriveGiteeGitUrl,
  gitRemoteAuthEnv,
  isProtectedPath,
  lsRemoteExactRefSha,
  redactSecrets,
  summarizeStderr,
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
    taskId?: string;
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
  /**
   * Live mode with a local sandbox repo only: the same base checks `git_create_pr` runs before pushing (sandbox base
   * branch, ancestry, simulated merge into the current remote base). Returns the paths the merge would change.
   */
  previewCandidate?(o: { candidateSha: string; base: string; taskId: string; token: string; world: ProxyDb }): Promise<{
    base: string;
    baseSha: string;
    paths: string[];
  }>;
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
  /** Allowed head branch prefixes for git_create_pr (defaults to ["ll/"]). Empty prefixes are refused. */
  allowedBranchPrefixes?: string[];
  /**
   * When true, after human approval of git_merge_pr (and after verifying state=open and head.sha === candidateSha),
   * proxy calls POST /pulls/:n/review and POST /pulls/:n/test (with {"force":false}) before PUT /merge, then rechecks head.sha.
   * Defaults to false so Gitee's native review/test gate is not bypassed unless explicitly opted in.
   */
  autoApprovePr?: boolean;
}

const FORBIDDEN_PUSH_BRANCHES = new Set(["master", "main", "head", "develop", "dev"]);
const FULL_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

async function readGiteeError(res: Response, secrets: readonly string[] = []): Promise<string> {
  const raw = await res.text().catch(() => "");
  let detail = "";
  if (raw) {
    const pick = (v: unknown): string =>
      typeof v === "string" ? v.trim() : v && typeof v === "object" ? JSON.stringify(v) : "";
    try {
      const parsed = JSON.parse(raw) as any;
      detail = pick(parsed?.message) || pick(parsed?.error) || raw.trim();
    } catch {
      detail = raw.trim();
    }
  }
  return redactSecrets(detail, secrets).slice(0, 300);
}

const formatGiteeError = (action: string, status: number, reason: string) =>
  `${action} failed (${status})${reason ? `: ${reason}` : ""}`;

function isDuplicatePrError(status: number, reason: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /(?:已存在|已经存在).*(?:Pull Request|PR)|存在相同.*(?:源分支|目标分支|Pull Request)|already exists.*(?:pull request|pr)|(?:pull request|pr).*already exists/i.test(
    reason,
  );
}

function matchesSameRepo(repoObj: any, owner: string, repo: string): boolean {
  if (!repoObj || typeof repoObj !== "object") return false;
  const expectedFull = `${owner}/${repo}`.toLowerCase();
  const full = repoObj.full_name ?? repoObj.path_with_namespace;
  if (typeof full === "string" && full.trim()) {
    return full.trim().toLowerCase() === expectedFull;
  }
  const repoOwner = repoObj.namespace?.path ?? repoObj.owner?.login;
  const repoName = repoObj.path ?? repoObj.name;
  if (typeof repoOwner === "string" && typeof repoName === "string" && repoOwner.trim() && repoName.trim()) {
    return repoOwner.trim().toLowerCase() === owner.toLowerCase() && repoName.trim().toLowerCase() === repo.toLowerCase();
  }
  return false;
}

/** Strict positive integer PR number check: accepts number or canonical digit string, rejects booleans/arrays/floats. */
function parsePositivePrNumber(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  if (typeof raw === "string" && /^[1-9]\d*$/.test(raw)) {
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

/**
 * Classifies `git push --porcelain` failure strictly from the target ref's porcelain status line (G3-M2).
 * Only returns true when Git exited 1 cleanly (`Done` present, no `fatal:`), reported `!\t...:refs/heads/<branch>\t[(remote )?rejected]`,
 * and applied zero ref updates — ensuring `external_intents` is never released after a partial/uncertain remote write.
 */
export function isPorcelainRefRejected(stdout: string, stderr: string, exitCode: number, branch: string): boolean {
  if (exitCode !== 1) return false;
  if (/^fatal:/im.test(stderr)) return false;
  const targetSuffix = `:refs/heads/${branch}`;
  let targetRejected = false;
  let sawDone = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine === "Done") {
      sawDone = true;
      continue;
    }
    const m = /^([ +\-*=!])\t([^\t]+)\t(.+)$/.exec(rawLine);
    if (!m) continue;
    const [, flag, refPair, summary] = m;
    if (flag === "!") {
      if (refPair!.endsWith(targetSuffix) && /^\[(?:remote )?rejected\]/i.test(summary!)) {
        targetRejected = true;
      }
    } else {
      return false;
    }
  }
  return targetRejected && sawDone;
}

export function createLiveGiteeAdapter(opts: LiveGiteeOptions): GiteeAdapter {
  const apiBase = (opts.apiBase?.trim() || "https://gitee.com/api/v5").replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const exec = opts.exec ?? defaultExec;
  const repoUrl = `${apiBase}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}`;
  const gitRemoteUrl = opts.remoteUrl ?? deriveGiteeGitUrl(opts.owner, opts.repo, apiBase);
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const allowedPrefixes = opts.allowedBranchPrefixes ?? ["ll/"];
  if (!allowedPrefixes.length) {
    throw new Error("allowedBranchPrefixes must not be empty");
  }
  for (const p of allowedPrefixes) assertSafeBranchPrefix(p);
  const call = (url: string, init: RequestInit = {}) => doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const tokenSecrets = (token?: string) => {
    if (!token) return [];
    const user = opts.gitUsername ?? "oauth2";
    return [token, Buffer.from(token, "utf8").toString("base64"), Buffer.from(`${user}:${token}`, "utf8").toString("base64")];
  };

  const baseGitArgs = (repoRoot: string) => [
    "-c", "safe.directory=*", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "core.excludesFile=/dev/null", "-c", "core.autocrlf=false", "-c", "gc.auto=0",
    "-C", repoRoot,
  ];

  /**
   * Binds a sandbox candidate to the PR target branch before anything is pushed (G3-M4, G4-M1):
   * - the sandbox must have been built from `baseName` itself (recorded host-side as baseBranch);
   * - its base commit must be the current remote tip of `baseName` or an ancestor of it;
   * - when the tip moved on, `git merge-tree` simulates the merge (rename detection included) and every path the merge
   *   changes relative to the tip must be one the host fence already verified, and none may be protected.
   * Returns the paths the PR would change against the current tip.
   */
  async function verifyCandidate(candidateSha: string, baseName: string, token: string, world: ProxyDb, taskId?: string) {
    const repoRoot = opts.repoRoot!;
    if (!FULL_SHA_RE.test(candidateSha)) {
      throw new ToolError("BAD_ARGS", `candidateSha must be a full 40- or 64-character lowercase hex SHA, got ${JSON.stringify(candidateSha)}`, 400);
    }
    const ev = taskId ? world.sandboxEvidence(taskId, candidateSha) : undefined;
    if (!ev || !ev.baseSha || !FULL_SHA_RE.test(ev.baseSha)) {
      throw new ToolError(
        "UNVERIFIED_CANDIDATE",
        `candidateSha ${candidateSha} has no completed sandbox record with baseSha for task ${taskId ?? "<missing>"}`,
        403,
      );
    }
    const baseGit = baseGitArgs(repoRoot);
    const resolved = await exec("git", [...baseGit, "rev-parse", "--verify", "--quiet", "--end-of-options", `${candidateSha}^{commit}`]);
    if (resolved.code !== 0 || resolved.stdout.trim() !== candidateSha) {
      throw new ToolError("CANDIDATE_NOT_FOUND", `candidate commit ${candidateSha} not found in local sandbox repo`, 400);
    }
    const { env: authEnv, secrets } = gitRemoteAuthEnv(gitRemoteUrl, token, opts.gitUsername);
    const hostFail = (what: string, r: { code: number; stderr: string; timedOut?: boolean }) =>
      r.timedOut
        ? new ToolError("GIT_PUSH_FAILED", `${what} timed out`, 504)
        : new ToolError("GIT_PUSH_FAILED", `${what} failed (${r.code}): ${summarizeStderr(redactSecrets(r.stderr, secrets), 300)}`, 502);

    // Exact commit of the remote target branch (exact ref match, no suffix tail-matching).
    const lsBase = await exec("git", [...baseGit, "ls-remote", "--heads", "--", gitRemoteUrl, `refs/heads/${baseName}`], {
      env: authEnv,
      timeoutMs: 60_000,
    });
    if (lsBase.timedOut || lsBase.code !== 0) throw hostFail(`git ls-remote for base ${baseName}`, lsBase);
    const remoteBaseSha = lsRemoteExactRefSha(lsBase.stdout, `refs/heads/${baseName}`);
    if (!remoteBaseSha) {
      throw new ToolError("BAD_ARGS", `target base branch ${JSON.stringify(baseName)} does not exist on remote`, 400);
    }
    if (ev.baseBranch !== baseName) {
      throw new ToolError(
        "BASE_MISMATCH",
        `sandbox was built from ${ev.baseBranch ? `branch ${JSON.stringify(ev.baseBranch)}` : "an unrecorded base branch"}, not the PR target ${JSON.stringify(baseName)}; rerun sandbox_run_blueprint with base_ref ${JSON.stringify(baseName)}`,
        403,
      );
    }
    if (ev.baseSha === remoteBaseSha) return { baseSha: remoteBaseSha, paths: [...ev.changedFiles], authEnv, secrets, baseGit };

    // Objects only: no ref, no FETCH_HEAD, so this never races sandbox fetches on refs/remotes/origin/* (G4-S3).
    const haveBase = await exec("git", [...baseGit, "rev-parse", "--verify", "--quiet", "--end-of-options", `${remoteBaseSha}^{commit}`]);
    if (haveBase.code !== 0 || haveBase.stdout.trim() !== remoteBaseSha) {
      const fetchedBase = await exec(
        "git",
        [...baseGit, "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", gitRemoteUrl, `refs/heads/${baseName}`],
        { env: authEnv, timeoutMs: 60_000 },
      );
      if (fetchedBase.timedOut || fetchedBase.code !== 0) throw hostFail(`git fetch for base ${baseName}`, fetchedBase);
    }
    const isAncestor = await exec("git", [...baseGit, "merge-base", "--is-ancestor", "--", ev.baseSha, remoteBaseSha]);
    if (isAncestor.code === 1) {
      throw new ToolError(
        "BASE_MISMATCH",
        `sandbox baseSha ${ev.baseSha.slice(0, 12)} is not an ancestor of target base branch ${JSON.stringify(baseName)} (${remoteBaseSha.slice(0, 12)})`,
        403,
      );
    }
    if (isAncestor.code !== 0) throw hostFail("git merge-base check", isAncestor);

    // Simulate the merge into the current tip; renames on the base side can move the sandbox edit to another path (G4-M1).
    const merged = await exec("git", [...baseGit, "merge-tree", "--write-tree", "--no-messages", remoteBaseSha, candidateSha], { timeoutMs: 60_000 });
    if (merged.code === 1) {
      throw new ToolError("BASE_MISMATCH", `candidate ${candidateSha.slice(0, 12)} conflicts with ${JSON.stringify(baseName)} (${remoteBaseSha.slice(0, 12)})`, 409);
    }
    const mergedTree = merged.stdout.split(/\r?\n/)[0]?.trim() ?? "";
    if (merged.timedOut || merged.code !== 0 || !FULL_SHA_RE.test(mergedTree)) throw hostFail("git merge-tree", merged);
    const diff = await exec("git", [...baseGit, "diff-tree", "-r", "--name-only", "--no-renames", "-z", remoteBaseSha, mergedTree]);
    if (diff.timedOut || diff.code !== 0) throw hostFail("git diff-tree", diff);
    const paths = diff.stdout.split("\0").filter(Boolean);
    const verified = new Set(ev.changedFiles);
    const bad = paths.filter((p) => !verified.has(p) || isProtectedPath(p));
    if (bad.length) {
      throw new ToolError(
        "BASE_MISMATCH",
        `merging into ${JSON.stringify(baseName)} would change paths the sandbox fence never verified: ${bad.slice(0, 10).join(", ")}`,
        403,
      );
    }
    return { baseSha: remoteBaseSha, paths, authEnv, secrets, baseGit };
  }

  async function pushCandidate(
    candidateSha: string,
    branch: string,
    baseName: string,
    token: string,
    world: ProxyDb,
    taskId?: string,
  ): Promise<void> {
    if (!opts.repoRoot) return;
    const { authEnv, secrets, baseGit } = await verifyCandidate(candidateSha, baseName, token, world, taskId);
    const pushed = await exec(
      "git",
      [...baseGit, "push", "--porcelain", "--no-follow-tags", "--", gitRemoteUrl, `${candidateSha}:refs/heads/${branch}`],
      { env: authEnv, timeoutMs: 120_000 },
    );
    if (pushed.timedOut) {
      throw new ToolError("GIT_PUSH_FAILED", `git push to ${branch} timed out`, 504, false, true);
    }
    if (pushed.code !== 0) {
      // Classify on git's own porcelain lines; redact BEFORE truncating anything returned to the caller (G-M1, G3-M2).
      // The porcelain `!` lines carry the rejection reason, so they lead the summary (G4-S2).
      const fullStdout = redactSecrets(pushed.stdout, secrets);
      const fullStderr = redactSecrets(pushed.stderr, secrets);
      const statusLines = fullStdout.split(/\r?\n/).filter((l) => l.startsWith("!\t")).map((l) => l.replace(/\t/g, " "));
      const summary = summarizeStderr([...statusLines, fullStderr].filter(Boolean).join("\n") || fullStdout, 300);
      if (isPorcelainRefRejected(pushed.stdout, pushed.stderr, pushed.code, branch)) {
        // Definitive porcelain refusal for the target ref with zero updates written: release external_intents.
        throw new ToolError("GIT_PUSH_REJECTED", `git push to ${branch} rejected: ${summary}`, 409, false, false);
      }
      throw new ToolError("GIT_PUSH_FAILED", `git push to ${branch} failed (${pushed.code}): ${summary}`, 502, false, true);
    }
  }

  function formatPrResult(data: any, candidateSha?: string, keepIntent = false) {
    const number = parsePositivePrNumber(data?.number);
    if (number === null) {
      throw new ToolError("GITEE_ERROR", `gitee returned invalid PR number: ${JSON.stringify(data?.number)}`, 502, false, keepIntent);
    }
    const url = String(data.html_url ?? `https://gitee.com/${opts.owner}/${opts.repo}/pulls/${number}`);
    // Report the remote head as is; never paper over it with the approved SHA (the merge gate compares them).
    const headSha = typeof data.head?.sha === "string" ? data.head.sha : undefined;
    const headShaMatches = !candidateSha || (!!headSha && headSha === candidateSha);
    return { number, url, ...(candidateSha ? { candidateSha } : {}), ...(headSha ? { headSha } : {}), headShaMatches };
  }

  return {
    ...(opts.repoRoot
      ? {
          async previewCandidate({ candidateSha, base, taskId, token, world }: { candidateSha: string; base: string; taskId: string; token: string; world: ProxyDb }) {
            const baseName = assertSafeBranchName(base);
            const { baseSha, paths } = await verifyCandidate(candidateSha, baseName, token, world, taskId);
            return { base: baseName, baseSha, paths };
          },
        }
      : {}),
    async listPullRequests({ branch, token }) {
      const q = new URLSearchParams({ state: "open" });
      if (branch) q.set("head", branch);
      const r = await call(`${repoUrl}/pulls?${q.toString()}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      if (!r.ok) {
        const reason = await readGiteeError(r, tokenSecrets(token));
        throw new ToolError(
          "GITEE_ERROR",
          formatGiteeError("gitee list PRs", r.status, reason),
          r.status >= 400 && r.status < 500 ? r.status : 502,
        );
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
    async createPullRequest({ title, branch, base, body, candidateSha, taskId, idemKey, now, token, world }) {
      const safeBranch = assertSafeBranchName(branch);
      const baseName = assertSafeBranchName(base ?? "master");
      if (safeBranch === baseName || FORBIDDEN_PUSH_BRANCHES.has(safeBranch.toLowerCase())) {
        throw new ToolError("BAD_ARGS", `refusing to use protected or base branch as PR head: ${JSON.stringify(safeBranch)}`, 400);
      }
      if (!allowedPrefixes.some((p) => safeBranch.startsWith(p))) {
        throw new ToolError(
          "BAD_ARGS",
          `PR branch ${JSON.stringify(safeBranch)} must start with an allowed prefix (${allowedPrefixes.join(", ")})`,
          400,
        );
      }
      if (opts.repoRoot && !candidateSha) {
        throw new ToolError("BAD_ARGS", "candidateSha is required when local sandbox repo is configured", 400);
      }
      if (candidateSha !== undefined && !FULL_SHA_RE.test(candidateSha)) {
        throw new ToolError("BAD_ARGS", `candidateSha must be a full 40- or 64-character lowercase hex SHA, got ${JSON.stringify(candidateSha)}`, 400);
      }
      let pushedRemote = false;
      if (candidateSha && opts.repoRoot) {
        await pushCandidate(candidateSha, safeBranch, baseName, token, world, taskId);
        pushedRemote = true;
      }
      const secrets = tokenSecrets(token);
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
        const reason = await readGiteeError(r, secrets);
        // Only recover an existing open PR when Gitee explicitly reports a duplicate PR, and strictly verify
        // same-repo ownership, head/base refs, state=open, head.sha === candidateSha, and uniqueness (G-B1).
        if (isDuplicatePrError(r.status, reason)) {
          const q = new URLSearchParams({ state: "open", head: safeBranch, base: baseName, per_page: "100" });
          const lookup = await call(`${repoUrl}/pulls?${q.toString()}`, {
            headers: { authorization: `Bearer ${token}` },
          }).catch(() => null);
          if (lookup?.ok) {
            const list = (await lookup.json().catch(() => [])) as any[];
            const matches = Array.isArray(list)
              ? list.filter((p) => {
                  const prNum = parsePositivePrNumber(p?.number);
                  if (prNum === null) return false;
                  if (p?.state !== "open") return false;
                  if (p?.base?.ref !== baseName) return false;
                  if (p?.head?.ref !== safeBranch) return false;
                  if (!matchesSameRepo(p?.head?.repo, opts.owner, opts.repo)) return false;
                  if (typeof p?.head?.label === "string" && p.head.label.includes(":")) {
                    const idx = p.head.label.indexOf(":");
                    const lblOwner = p.head.label.slice(0, idx);
                    const lblRef = p.head.label.slice(idx + 1);
                    if (lblOwner.toLowerCase() !== opts.owner.toLowerCase() || lblRef !== safeBranch) return false;
                  }
                  if (candidateSha && (typeof p?.head?.sha !== "string" || p.head.sha !== candidateSha)) return false;
                  return true;
                })
              : [];
            if (matches.length === 1) {
              const result = formatPrResult(matches[0], candidateSha, pushedRemote);
              world.record(idemKey, "git", "pull_request", { title, branch: safeBranch, ...result }, now);
              return result;
            }
          }
        }
        throw new ToolError(
          "GITEE_ERROR",
          formatGiteeError("gitee create PR", r.status, reason),
          r.status >= 400 && r.status < 500 ? r.status : 502,
          false,
          pushedRemote,
        );
      }
      const data = (await r.json().catch(() => ({}))) as any;
      const result = formatPrResult(data, candidateSha, true);
      world.record(idemKey, "git", "pull_request", { title, branch: safeBranch, ...result }, now);
      return result;
    },
    async mergePullRequest({ prNumber, candidateSha, mergeMethod, idemKey, now, token, world }) {
      if (!FULL_SHA_RE.test(candidateSha)) {
        throw new ToolError("BAD_ARGS", `candidateSha must be a full 40- or 64-character lowercase hex SHA, got ${JSON.stringify(candidateSha)}`, 400);
      }
      const secrets = tokenSecrets(token);
      const prPath = `${repoUrl}/pulls/${encodeURIComponent(String(prNumber))}`;
      const fetchPr = async (keepIntent: boolean) => {
        const getRes = await call(prPath, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (!getRes.ok) {
          const reason = await readGiteeError(getRes, secrets);
          throw new ToolError(
            "GITEE_ERROR",
            formatGiteeError(`gitee get PR #${prNumber}`, getRes.status, reason),
            getRes.status >= 400 && getRes.status < 500 ? getRes.status : 502,
            false,
            keepIntent,
          );
        }
        const pr = (await getRes.json().catch(() => ({}))) as any;
        if (pr.state !== "open") throw new ToolError("PR_NOT_OPEN", `PR #${prNumber} is ${String(pr.state)}, not open`, 409, false, keepIntent);
        const currentHead = pr.head?.sha;
        if (!currentHead || currentHead !== candidateSha) {
          throw new ToolError(
            "HEAD_SHA_MISMATCH",
            `PR #${prNumber} head sha ${String(currentHead)} != approved ${candidateSha}`,
            409,
            false,
            keepIntent,
          );
        }
        return pr;
      };

      const pr = await fetchPr(false);
      let didMutate = false;
      if (opts.autoApprovePr) {
        const authJson = { "content-type": "application/json", authorization: `Bearer ${token}` };
        const acceptedCount = (list: unknown) =>
          Array.isArray(list) ? list.filter((u: any) => u?.accept === true).length : 0;
        const needReview = Number(pr.assignees_number) > 0 && acceptedCount(pr.assignees) < Number(pr.assignees_number);
        const needTest = Number(pr.testers_number) > 0 && acceptedCount(pr.testers) < Number(pr.testers_number);
        if (needReview) {
          const revRes = await call(`${prPath}/review`, { method: "POST", headers: authJson, body: JSON.stringify({ force: false }) });
          if (!revRes.ok) {
            const reason = await readGiteeError(revRes, secrets);
            throw new ToolError(
              "GITEE_ERROR",
              formatGiteeError(`gitee review PR #${prNumber}`, revRes.status, reason),
              revRes.status >= 400 && revRes.status < 500 ? revRes.status : 502,
              false,
              didMutate,
            );
          }
          didMutate = true;
        }
        if (needTest) {
          const testRes = await call(`${prPath}/test`, { method: "POST", headers: authJson, body: JSON.stringify({ force: false }) });
          if (!testRes.ok) {
            const reason = await readGiteeError(testRes, secrets);
            throw new ToolError(
              "GITEE_ERROR",
              formatGiteeError(`gitee test PR #${prNumber}`, testRes.status, reason),
              testRes.status >= 400 && testRes.status < 500 ? testRes.status : 502,
              false,
              didMutate,
            );
          }
          didMutate = true;
        }
        if (didMutate) {
          // Re-verify PR state & head SHA after /review or /test before calling /merge to narrow TOCTOU (G-M4).
          await fetchPr(true);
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
        const reason = await readGiteeError(mergeRes, secrets);
        throw new ToolError(
          "GITEE_ERROR",
          formatGiteeError(`gitee merge PR #${prNumber}`, mergeRes.status, reason),
          mergeRes.status >= 400 && mergeRes.status < 500 ? mergeRes.status : 502,
          false,
          didMutate,
        );
      }
      world.record(idemKey, "git", "merge", { prNumber, candidateSha }, now);
      return { merged: true, prNumber, candidateSha };
    },
  };
}
