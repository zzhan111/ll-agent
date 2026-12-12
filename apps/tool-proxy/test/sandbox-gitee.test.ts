import { approvalProof } from "@ll/durable-kernel";
import { describe, expect, it } from "vitest";
import {
  assertInferenceOnlyUrl,
  assertOwnedPaths,
  assertZeroSecretSandboxEnv,
  createLiveGiteeAdapter,
  createProxyApp,
  ProxyDb,
  SandboxRunner,
  type ProxyTool,
} from "../src/index.js";

const SECRET = "appr-secret";
const TOKEN = "host-tech-token";

describe("tech sandbox security & isolation (T16, T17, T18)", () => {
  it("enforces zero secrets in sandbox env and inference-only LLM proxy URL (T16)", () => {
    expect(() => assertZeroSecretSandboxEnv({ LLM_BASE_URL: "http://127.0.0.1:8080/v1", TASK_ID: "t1" })).not.toThrow();
    expect(() => assertZeroSecretSandboxEnv({ GIT_TOKEN: "secret" })).toThrow(/GIT_TOKEN/);
    expect(() => assertZeroSecretSandboxEnv({ APPROVAL_SECRET: "secret" })).toThrow(/APPROVAL_SECRET/);
    expect(() => assertZeroSecretSandboxEnv({ HOST_TOKEN: "secret" })).toThrow(/HOST_TOKEN/);

    expect(assertInferenceOnlyUrl("http://127.0.0.1:3425/v1/")).toBe("http://127.0.0.1:3425/v1");
    expect(() => assertInferenceOnlyUrl("http://127.0.0.1:3425/mcp/github")).toThrow(/control\/MCP/);
    expect(() => assertInferenceOnlyUrl("http://127.0.0.1:3425/admin/providers")).toThrow(/control\/MCP/);
    expect(() => assertInferenceOnlyUrl("http://127.0.0.1:4000/internal/approvals")).toThrow(/control\/MCP/);
    expect(() => assertInferenceOnlyUrl("http://user:pass@127.0.0.1:3425/v1")).toThrow(/credentials/);
  });

  it("host-side owned_paths fence blocks protected files and out-of-bounds modifications (T17)", async () => {
    expect(() => assertOwnedPaths(["src/orders/service.ts"], ["src/orders/**"])).not.toThrow();
    expect(() => assertOwnedPaths([".github/workflows/ci.yml"], ["**"])).toThrow(/protected path/);
    expect(() => assertOwnedPaths(["docs/invariants.json"], ["docs/**"])).toThrow(/protected path/);
    expect(() => assertOwnedPaths(["Dockerfile"], ["**"])).toThrow(/protected path/);
    expect(() => assertOwnedPaths(["../secret.txt"], ["src/**"])).toThrow(/unsafe path/);
    expect(() => assertOwnedPaths(["apps/gateway/src/gateway.ts"], ["apps/console/**"])).toThrow(/outside owned_paths/);

    const db = new ProxyDb(":memory:");
    const sandbox = new SandboxRunner({
      db,
      driver: {
        async run() {
          return {
            containerId: "c-bad",
            candidateSha: "sha-bad",
            changedFiles: ["docs/invariants.json"],
            diffSummary: "sneaky edit",
            checksSummary: "ok",
            rounds: 1,
          };
        },
      },
    });
    const app = createProxyApp({
      domain: "tech",
      db,
      approvalSecret: SECRET,
      callers: { [TOKEN]: { name: "host-tech" } },
      sandbox,
    });
    const res = await app.request("/v1/tools/sandbox_run_blueprint", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
        "x-task-id": "sre-1",
        "idempotency-key": "sre-1:sb1",
      },
      body: JSON.stringify({
        args: { task_prompt: "fix bug", owned_paths: ["src/**"] },
      }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("OWNED_PATHS_VIOLATION");
  });

  it("sandbox_jobs re-attaches after crash/timeout without launching a second container (T18)", async () => {
    const db = new ProxyDb(":memory:");
    let launches = 0;
    let reattachedCount = 0;
    const sandbox = new SandboxRunner({
      db,
      driver: {
        async run() {
          launches++;
          return {
            containerId: "c-1",
            candidateSha: "sha-reattach-1",
            changedFiles: ["src/orders/service.ts"],
            diffSummary: "1 file",
            checksSummary: "typecheck ✔",
            rounds: 1,
          };
        },
        async reattach(containerId) {
          reattachedCount++;
          expect(containerId).toBe("c-1");
          return {
            containerId: "c-1",
            candidateSha: "sha-reattach-1",
            changedFiles: ["src/orders/service.ts"],
            diffSummary: "1 file",
            checksSummary: "typecheck ✔",
            rounds: 1,
          };
        },
      },
    });

    // Simulate a previous attempt that started container c-1 and left sandbox_jobs RUNNING when host crashed
    db.insertSandboxJob({ idemKey: "sre-1:sb-crash", taskId: "sre-1", containerId: "c-1", startedAt: 1000 });
    const reattached = await sandbox.runBlueprint({
      taskId: "sre-1",
      idemKey: "sre-1:sb-crash",
      taskPrompt: "fix bug",
      ownedPaths: ["src/**"],
    });
    expect(reattached).toMatchObject({ candidateSha: "sha-reattach-1", reattached: true, launchCount: 1 });
    expect(launches).toBe(0);
    expect(reattachedCount).toBe(1);

    // Calling again hits cached DONE row (still 0 extra container launches)
    const replay = await sandbox.runBlueprint({
      taskId: "sre-1",
      idemKey: "sre-1:sb-crash",
      taskPrompt: "fix bug",
      ownedPaths: ["src/**"],
    });
    expect(replay).toMatchObject({ candidateSha: "sha-reattach-1", reattached: true, launchCount: 1 });
    expect(launches).toBe(0);
  });

  it("trips check fuse when local checks exceed 2 rounds (429)", async () => {
    const db = new ProxyDb(":memory:");
    const sandbox = new SandboxRunner({
      db,
      driver: {
        async run() {
          return {
            containerId: "c-fuse",
            candidateSha: "sha-x",
            changedFiles: ["src/a.ts"],
            diffSummary: "x",
            checksSummary: "failed",
            rounds: 3,
          };
        },
      },
    });
    await expect(
      sandbox.runBlueprint({ taskId: "sre-2", idemKey: "sre-2:sb", taskPrompt: "fix", ownedPaths: ["src/**"] }),
    ).rejects.toMatchObject({ code: "CHECK_FUSE_TRIPPED", status: 429 });
  });

  it("finance proxy rejects sandbox_run_blueprint due to exec/code tags", () => {
    const db = new ProxyDb(":memory:");
    const bad: ProxyTool = {
      name: "sandbox_run_blueprint",
      domain: "finance",
      risk: "read",
      tags: ["exec", "code"],
      required: [],
      handler: () => ({}),
    };
    expect(() =>
      createProxyApp({
        domain: "finance",
        db,
        approvalSecret: SECRET,
        callers: { tok: { name: "host-finance" } },
        extraTools: [bad],
      }),
    ).toThrow(/forbidden/);
  });
});

describe("Gitee live adapter & anti-TOCTOU merge gate (T19)", () => {
  it("lists, creates, and merges PR; rejects merge with 409 HEAD_SHA_MISMATCH if head changed after approval", async () => {
    const db = new ProxyDb(":memory:");
    const approvedSha = "1".repeat(40);
    const tamperedSha = "9".repeat(40);
    let currentHeadSha = approvedSha;
    const requests: string[] = [];
    const gitee = createLiveGiteeAdapter({
      owner: "acme",
      repo: "shop",
      apiBase: "https://gitee.internal/api/v5",
      fetch: (async (url: any, init: any) => {
        const method = (init?.method ?? "GET").toUpperCase();
        requests.push(`${method} ${url}`);
        if (method === "GET" && String(url).includes("/pulls?")) {
          return new Response(JSON.stringify([{ number: 12, title: "fix", html_url: "https://gitee.internal/acme/shop/pulls/12", head: { ref: "ll/fix-1", sha: currentHeadSha } }]), { status: 200 });
        }
        if (method === "POST" && String(url).endsWith("/pulls")) {
          return new Response(JSON.stringify({ number: 12, html_url: "https://gitee.internal/acme/shop/pulls/12", head: { sha: currentHeadSha } }), { status: 201 });
        }
        if (method === "GET" && String(url).endsWith("/pulls/12")) {
          return new Response(JSON.stringify({ number: 12, state: "open", head: { sha: currentHeadSha } }), { status: 200 });
        }
        if (method === "PUT" && String(url).endsWith("/pulls/12/merge")) {
          return new Response(JSON.stringify({ merged: true }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    const app = createProxyApp({
      domain: "tech",
      db,
      approvalSecret: SECRET,
      callers: { [TOKEN]: { name: "host-tech" } },
      gitee,
    });

    // 1. Create PR with valid approval proof
    const createArgs = { title: "fix npe", branch: "ll/fix-1", diff: "--- a\n+++ b", candidateSha: approvedSha };
    const pCreate = approvalProof(SECRET, {
      domain: "tech", taskId: "sre-1", outboxId: "ob-c", tool: "git_create_pr", args: createArgs, artifactHash: approvedSha,
    });
    const rCreate = await app.request("/v1/tools/git_create_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
        "x-task-id": "sre-1",
        "idempotency-key": "sre-1:c1",
        "x-outbox-id": "ob-c",
        "x-approval-proof": pCreate,
      },
      body: JSON.stringify({ args: createArgs }),
    });
    expect(rCreate.status).toBe(200);
    expect((await rCreate.json()).result.number).toBe(12);

    // 2. Simulate branch tamper after approval -> HEAD_SHA_MISMATCH (409)
    currentHeadSha = tamperedSha;
    const mergeArgs = { pr_number: 12, candidateSha: approvedSha };
    const pMerge = approvalProof(SECRET, {
      domain: "tech", taskId: "sre-1", outboxId: "ob-m1", tool: "git_merge_pr", args: mergeArgs, artifactHash: approvedSha,
    });
    const rMismatch = await app.request("/v1/tools/git_merge_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
        "x-task-id": "sre-1",
        "idempotency-key": "sre-1:m1",
        "x-outbox-id": "ob-m1",
        "x-approval-proof": pMerge,
      },
      body: JSON.stringify({ args: mergeArgs }),
    });
    expect(rMismatch.status).toBe(409);
    expect((await rMismatch.json()).error.code).toBe("HEAD_SHA_MISMATCH");

    // 3. Matching head SHA merges cleanly
    currentHeadSha = approvedSha;
    const rOk = await app.request("/v1/tools/git_merge_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
        "x-task-id": "sre-1",
        "idempotency-key": "sre-1:m2",
        "x-outbox-id": "ob-m1",
        "x-approval-proof": pMerge,
      },
      body: JSON.stringify({ args: mergeArgs }),
    });
    expect(rOk.status).toBe(200);
    expect((await rOk.json()).result).toEqual({ merged: true, prNumber: 12, candidateSha: approvedSha });
    expect(requests).toContain("PUT https://gitee.internal/api/v5/repos/acme/shop/pulls/12/merge");
  });
});
