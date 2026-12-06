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

export function createLiveGiteeAdapter(opts: {
  owner: string;
  repo: string;
  apiBase?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): GiteeAdapter {
  const apiBase = (opts.apiBase ?? "https://gitee.com/api/v5").replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const repoUrl = `${apiBase}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}`;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const call = (url: string, init: RequestInit = {}) => doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });

  return {
    async listPullRequests({ branch, token }) {
      const q = new URLSearchParams({ state: "open" });
      if (branch) q.set("head", branch);
      const r = await call(`${repoUrl}/pulls?${q.toString()}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      if (!r.ok) throw new ToolError("GITEE_ERROR", `gitee list PRs failed (${r.status})`, 502);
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
      const r = await call(`${repoUrl}/pulls`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          title,
          head: branch,
          base: base ?? "master",
          body: body ?? "",
        }),
      });
      const data = (await r.json().catch(() => ({}))) as any;
      if (!r.ok) {
        throw new ToolError("GITEE_ERROR", `gitee create PR failed (${r.status}): ${data.message ?? ""}`, 502);
      }
      const number = Number(data.number);
      const url = String(data.html_url ?? `https://gitee.com/${opts.owner}/${opts.repo}/pulls/${number}`);
      // Report the remote head as is; never paper over it with the approved SHA (the merge gate compares them).
      const headSha = typeof data.head?.sha === "string" ? data.head.sha : undefined;
      const headShaMatches = !candidateSha || (!!headSha && headSha === candidateSha);
      const result = { number, url, ...(candidateSha ? { candidateSha } : {}), ...(headSha ? { headSha } : {}), headShaMatches };
      world.record(idemKey, "git", "pull_request", { title, branch, ...result }, now);
      return result;
    },
    async mergePullRequest({ prNumber, candidateSha, mergeMethod, idemKey, now, token, world }) {
      const getRes = await call(`${repoUrl}/pulls/${encodeURIComponent(String(prNumber))}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const pr = (await getRes.json().catch(() => ({}))) as any;
      if (!getRes.ok) {
        throw new ToolError("GITEE_ERROR", `gitee get PR #${prNumber} failed (${getRes.status})`, getRes.status === 404 ? 404 : 502);
      }
      if (pr.state !== "open") throw new ToolError("PR_NOT_OPEN", `PR #${prNumber} is ${String(pr.state)}, not open`, 409);
      const currentHead = pr.head?.sha;
      if (!currentHead || currentHead !== candidateSha) {
        throw new ToolError(
          "HEAD_SHA_MISMATCH",
          `PR #${prNumber} head sha ${String(currentHead)} != approved ${candidateSha}`,
          409,
        );
      }
      const mergeRes = await call(`${repoUrl}/pulls/${encodeURIComponent(String(prNumber))}/merge`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ merge_method: mergeMethod ?? "merge" }),
      });
      if (!mergeRes.ok) {
        throw new ToolError("GITEE_ERROR", `gitee merge PR #${prNumber} failed (${mergeRes.status})`, 502);
      }
      world.record(idemKey, "git", "merge", { prNumber, candidateSha }, now);
      return { merged: true, prNumber, candidateSha };
    },
  };
}
