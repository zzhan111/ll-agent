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
    taskId?: string;
    idemKey: string;
    now: number;
    token: string;
    world: ProxyDb;
  }): Promise<{ merged: boolean; prNumber: number; candidateSha: string }>;
  /**
   * Live mode with a local sandbox repo only: the same base checks `git_create_pr` and `git_merge_pr` run before
   * pushing/merging (sandbox base branch, ancestry, simulated merge into the current remote base). Pass `base` for
   * `git_create_pr` or `prNumber` for `git_merge_pr`. Returns the paths the merge would change.
   */
  previewCandidate?(o: {
    candidateSha: string;
    base?: string;
    prNumber?: number;
    taskId: string;
    token: string;
    world: ProxyDb;
    timeoutMs?: number;
  }): Promise<{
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
  const call = (url: string, init: RequestInit = {}, reqTimeoutMs = timeoutMs) =>
    doFetch(url, { ...init, signal: AbortSignal.timeout(reqTimeoutMs) });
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
  const isolatedGitEnv = (): Record<string, string> => ({
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  });

  /**
   * Fetches a Gitee PR and verifies state=open and head.sha === candidateSha.
   * When `keepIntent` is false (pre-write read-only check), errors set `preWrite: true` so transient 5xx/timeouts
   * do not lock `external_intents` (G5-S4).
   */
  async function fetchOpenPr(
    prNumber: number,
    candidateSha: string,
    token: string,
    keepIntent: boolean,
    reqTimeoutMs = timeoutMs,
  ): Promise<any> {
    const secrets = tokenSecrets(token);
    const prPath = `${repoUrl}/pulls/${encodeURIComponent(String(prNumber))}`;
    const preWrite = !keepIntent;
    let getRes: Response;
    try {
      getRes = await call(prPath, { headers: { authorization: `Bearer ${token}` } }, reqTimeoutMs);
    } catch (e) {
      const timedOut = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
      throw new ToolError(
        "GITEE_ERROR",
        `gitee get PR #${prNumber} ${timedOut ? "timed out" : `failed: ${redactSecrets(String((e as Error)?.message ?? e), secrets).slice(0, 200)}`}`,
        timedOut ? 504 : 502,
        false,
        keepIntent,
        preWrite,
      );
    }
    if (!getRes.ok) {
      const reason = await readGiteeError(getRes, secrets);
      throw new ToolError(
        "GITEE_ERROR",
        formatGiteeError(`gitee get PR #${prNumber}`, getRes.status, reason),
        getRes.status >= 400 && getRes.status < 500 ? getRes.status : 502,
        false,
        keepIntent,
        preWrite,
      );
    }
    const pr = (await getRes.json().catch(() => ({}))) as any;
    if (pr.state !== "open") throw new ToolError("PR_NOT_OPEN", `PR #${prNumber} is ${String(pr.state)}, not open`, 409, false, keepIntent, preWrite);
    const currentHead = pr.head?.sha;
    if (!currentHead || currentHead !== candidateSha) {
      throw new ToolError(
        "HEAD_SHA_MISMATCH",
        `PR #${prNumber} head sha ${String(currentHead)} != approved ${candidateSha}`,
        409,
        false,
        keepIntent,
        preWrite,
      );
    }
    return pr;
  }

  /**
   * Binds a sandbox candidate to the PR target branch before pushing or merging (G3-M4, G4-M1, G5-M1):
   * - the sandbox must have been built from `baseName` itself (recorded host-side as baseBranch);
   * - its base commit must be the current remote tip of `baseName` or an ancestor of it;
   * - when the tip moved on, `git merge-tree` simulates the merge (rename & directory-rename detection explicitly
   *   enabled, host gitconfig isolated) and every path the merge changes relative to the tip must be one the host
   *   fence already verified, and none may be protected.
   * Returns the paths the PR would change against the current tip.
   */
  async function verifyCandidate(
    candidateSha: string,
    baseName: string,
    token: string,
    world: ProxyDb,
    taskId?: string,
    vOpts: { keepIntent?: boolean; gitTimeoutMs?: number } = {},
  ) {
    const repoRoot = opts.repoRoot!;
    const keepIntent = Boolean(vOpts.keepIntent);
    const preWrite = !keepIntent;
    const gitTimeoutMs = vOpts.gitTimeoutMs ?? 60_000;
    const localEnv = isolatedGitEnv();

    if (!FULL_SHA_RE.test(candidateSha)) {
      throw new ToolError(
        "BAD_ARGS",
        `candidateSha must be a full 40- or 64-character lowercase hex SHA, got ${JSON.stringify(candidateSha)}`,
        400,
        false,
        keepIntent,
        preWrite,
      );
    }
    const ev = taskId ? world.sandboxEvidence(taskId, candidateSha) : undefined;
    if (!ev || !ev.baseSha || !FULL_SHA_RE.test(ev.baseSha)) {
      throw new ToolError(
        "UNVERIFIED_CANDIDATE",
        `candidateSha ${candidateSha} has no completed sandbox record with baseSha for task ${taskId ?? "<missing>"}`,
        403,
        false,
        keepIntent,
        preWrite,
      );
    }
    const baseGit = baseGitArgs(repoRoot);
    const resolved = await exec(
      "git",
      [...baseGit, "rev-parse", "--verify", "--quiet", "--end-of-options", `${candidateSha}^{commit}`],
      { env: localEnv, timeoutMs: gitTimeoutMs },
    );
    if (resolved.code !== 0 || resolved.stdout.trim() !== candidateSha) {
      throw new ToolError(
        "CANDIDATE_NOT_FOUND",
        `candidate commit ${candidateSha} not found in local sandbox repo`,
        400,
        false,
        keepIntent,
        preWrite,
      );
    }
    const { env: authEnv, secrets } = gitRemoteAuthEnv(gitRemoteUrl, token, opts.gitUsername);
    const hostFail = (what: string, r: { code: number; stderr: string; timedOut?: boolean }) =>
      r.timedOut
        ? new ToolError("GIT_PUSH_FAILED", `${what} timed out`, 504, false, keepIntent, preWrite)
        : new ToolError("GIT_PUSH_FAILED", `${what} failed (${r.code}): ${summarizeStderr(redactSecrets(r.stderr, secrets), 300)}`, 502, false, keepIntent, preWrite);

    // Exact commit of the remote target branch (exact ref match, no suffix tail-matching).
    const lsBase = await exec("git", [...baseGit, "ls-remote", "--heads", "--", gitRemoteUrl, `refs/heads/${baseName}`], {
      env: authEnv,
      timeoutMs: gitTimeoutMs,
    });
    if (lsBase.timedOut || lsBase.code !== 0) throw hostFail(`git ls-remote for base ${baseName}`, lsBase);
    const remoteBaseSha = lsRemoteExactRefSha(lsBase.stdout, `refs/heads/${baseName}`);
    if (!remoteBaseSha) {
      throw new ToolError("BAD_ARGS", `target base branch ${JSON.stringify(baseName)} does not exist on remote`, 400, false, keepIntent, preWrite);
    }
    if (ev.baseBranch !== baseName) {
      throw new ToolError(
        "BASE_MISMATCH",
        `sandbox was built from ${ev.baseBranch ? `branch ${JSON.stringify(ev.baseBranch)}` : "an unrecorded base branch"}, not the PR target ${JSON.stringify(baseName)}; rerun sandbox_run_blueprint with base_ref ${JSON.stringify(baseName)}`,
        403,
        false,
        keepIntent,
        preWrite,
      );
    }
    if (ev.baseSha === remoteBaseSha) return { baseSha: remoteBaseSha, paths: [...ev.changedFiles], authEnv, secrets, baseGit };

    // Objects only: no ref, no FETCH_HEAD, so this never races sandbox fetches on refs/remotes/origin/* (G4-S3).
    const haveBase = await exec(
      "git",
      [...baseGit, "rev-parse", "--verify", "--quiet", "--end-of-options", `${remoteBaseSha}^{commit}`],
      { env: localEnv, timeoutMs: gitTimeoutMs },
    );
    if (haveBase.code !== 0 || haveBase.stdout.trim() !== remoteBaseSha) {
      const fetchedBase = await exec(
        "git",
        [...baseGit, "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", gitRemoteUrl, `refs/heads/${baseName}`],
        { env: authEnv, timeoutMs: gitTimeoutMs },
      );
      if (fetchedBase.timedOut || fetchedBase.code !== 0) throw hostFail(`git fetch for base ${baseName}`, fetchedBase);
    }
    const isAncestor = await exec(
      "git",
      [...baseGit, "merge-base", "--is-ancestor", "--", ev.baseSha, remoteBaseSha],
      { env: localEnv, timeoutMs: gitTimeoutMs },
    );
    if (isAncestor.code === 1) {
      throw new ToolError(
        "BASE_MISMATCH",
        `sandbox baseSha ${ev.baseSha.slice(0, 12)} is not an ancestor of target base branch ${JSON.stringify(baseName)} (${remoteBaseSha.slice(0, 12)})`,
        403,
        false,
        keepIntent,
        preWrite,
      );
    }
    if (isAncestor.code !== 0) throw hostFail("git merge-base check", isAncestor);

    // Simulate the merge into the current tip with host gitconfig isolated and rename detection explicitly enabled (G4-M1, G5-S1).
    const merged = await exec(
      "git",
      [...baseGit, "-c", "merge.renames=true", "-c", "merge.directoryRenames=conflict", "merge-tree", "--write-tree", "--no-messages", remoteBaseSha, candidateSha],
      { env: localEnv, timeoutMs: gitTimeoutMs },
    );
    if (merged.code === 1) {
      throw new ToolError(
        "BASE_MISMATCH",
        `candidate ${candidateSha.slice(0, 12)} conflicts with ${JSON.stringify(baseName)} (${remoteBaseSha.slice(0, 12)})`,
        409,
        false,
        keepIntent,
        preWrite,
      );
    }
    const mergedTree = merged.stdout.split(/\r?\n/)[0]?.trim() ?? "";
    if (merged.timedOut || merged.code !== 0 || !FULL_SHA_RE.test(mergedTree)) throw hostFail("git merge-tree", merged);
    const diff = await exec(
      "git",
      [...baseGit, "diff-tree", "-r", "--name-only", "--no-renames", "-z", remoteBaseSha, mergedTree],
      { env: localEnv, timeoutMs: gitTimeoutMs },
    );
    if (diff.timedOut || diff.code !== 0) throw hostFail("git diff-tree", diff);
    const paths = diff.stdout.split("\0").filter(Boolean);
    const verified = new Set(ev.changedFiles);
    const bad = paths.filter((p) => !verified.has(p) || isProtectedPath(p));
    if (bad.length) {
      throw new ToolError(
        "BASE_MISMATCH",
        `merging into ${JSON.stringify(baseName)} would change paths the sandbox fence never verified: ${bad.slice(0, 10).join(", ")}`,
        403,
        false,
        keepIntent,
        preWrite,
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
      // Append porcelain `!` lines AFTER fullStderr so summarizeStderr's tail slice preserves the rejection reason (G5-S2).
      const fullStdout = redactSecrets(pushed.stdout, secrets);
      const fullStderr = redactSecrets(pushed.stderr, secrets);
      const statusLines = fullStdout.split(/\r?\n/).filter((l) => l.startsWith("!\t")).map((l) => l.replace(/\t/g, " "));
      const summary = summarizeStderr([fullStderr, ...statusLines].filter(Boolean).join("\n") || fullStdout, 300);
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
          async previewCandidate({
            candidateSha,
            base,
            prNumber,
            taskId,
            token,
            world,
            timeoutMs: previewTimeoutMs,
          }: {
            candidateSha: string;
            base?: string;
            prNumber?: number;
            taskId: string;
            token: string;
            world: ProxyDb;
            timeoutMs?: number;
          }) {
            const stepTimeout = previewTimeoutMs ?? 8_000;
            let baseName: string;
            if (prNumber !== undefined) {
              const n = parsePositivePrNumber(prNumber);
              if (n === null) throw new ToolError("BAD_ARGS", `invalid prNumber: ${JSON.stringify(prNumber)}`, 400);
              const pr = await fetchOpenPr(n, candidateSha, token, false, stepTimeout);
              const rawBase = pr?.base?.ref;
              if (typeof rawBase !== "string" || !rawBase.trim()) {
                throw new ToolError("BASE_MISMATCH", `PR #${n} is missing base.ref`, 403);
              }
              baseName = assertSafeBranchName(rawBase);
            } else if (base !== undefined) {
              baseName = assertSafeBranchName(base);
            } else {
              throw new ToolError("BAD_ARGS", "previewCandidate requires base or prNumber", 400);
            }
            const { baseSha, paths } = await verifyCandidate(candidateSha, baseName, token, world, taskId, {
              gitTimeoutMs: stepTimeout,
            });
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
    async mergePullRequest({ prNumber, candidateSha, mergeMethod, taskId, idemKey, now, token, world }) {
      if (!FULL_SHA_RE.test(candidateSha)) {
        throw new ToolError("BAD_ARGS", `candidateSha must be a full 40- or 64-character lowercase hex SHA, got ${JSON.stringify(candidateSha)}`, 400);
      }
      const secrets = tokenSecrets(token);
      const prPath = `${repoUrl}/pulls/${encodeURIComponent(String(prNumber))}`;
      const verifyPrBase = async (prObj: any, keepIntent: boolean) => {
        if (!opts.repoRoot) return;
        const rawBase = prObj?.base?.ref;
        if (typeof rawBase !== "string" || !rawBase.trim()) {
          throw new ToolError(
            "BASE_MISMATCH",
            `PR #${prNumber} is missing base.ref; refusing to merge without verifying target base`,
            403,
            false,
            keepIntent,
            !keepIntent,
          );
        }
        let baseRef: string;
        try {
          baseRef = assertSafeBranchName(rawBase);
        } catch (e) {
          throw new ToolError("BASE_MISMATCH", `PR #${prNumber} has unsafe base.ref: ${(e as Error).message}`, 403, false, keepIntent, !keepIntent);
        }
        await verifyCandidate(candidateSha, baseRef, token, world, taskId, { keepIntent });
      };

      const pr = await fetchOpenPr(prNumber, candidateSha, token, false);
      // G5-M1: re-verify base branch & simulated merge before any write (/review, /test, /merge) so renames or PR
      // retargeting during the create->merge window cannot bypass T17 protected-path or owned_paths fences.
      await verifyPrBase(pr, false);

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
          // Re-verify PR state, head SHA, and base merge simulation after /review or /test before /merge (G-M4, G5-M1).
          const prAfter = await fetchOpenPr(prNumber, candidateSha, token, true);
          await verifyPrBase(prAfter, true);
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
