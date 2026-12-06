import { approvalProof } from "@ll/durable-kernel";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertInferenceOnlyUrl,
  assertOwnedPaths,
  createDockerSandboxDriver,
  createFileFinanceLedger,
  createLiveDingTalkSender,
  createProxyApp,
  defaultExec,
  ProxyDb,
  resolveProxyEnv,
  sandboxContainerId,
  SandboxRunner,
  Vault,
  type ExecFn,
  type SandboxDriverResult,
} from "../src/index.js";

const SECRET = "appr-secret";
const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("owned_paths fence: spelling and location bypasses (B1)", () => {
  it.each([
    ["./docs/invariants.json", ["**"]],
    ["docs//invariants.json", ["docs/**"]],
    ["docs/./invariants.json", ["docs/**"]],
    [".git/hooks/pre-commit", ["**"]],
    [".git/config", ["**"]],
    ["sub/.git/config", ["**"]],
    ["apps/foo/Dockerfile", ["apps/**"]],
    ["apps/foo/Dockerfile.prod", ["apps/**"]],
    ["deploy/.env", ["deploy/**"]],
    ["deploy/.env.production", ["deploy/**"]],
    ["deploy/docker-compose.override.yml", ["deploy/**"]],
    [".GITHUB/workflows/ci.yml", ["**"]],
    ["src\\..\\docs\\invariants.json", ["**"]],
    ["src/a.ts\0", ["**"]],
    ["C:/x/a.ts", ["**"]],
  ])("%j with owned %j -> 403", (file, owned) => {
    expect(() => assertOwnedPaths([file], owned)).toThrow(expect.objectContaining({ code: "OWNED_PATHS_VIOLATION", status: 403 }));
  });

  it("still allows ordinary owned files", () => {
    expect(() => assertOwnedPaths(["src/orders/service.ts", "src/.envelope.ts"], ["src/**"])).not.toThrow();
  });
});

describe("inference-only LLM URL (M1)", () => {
  it.each([
    "http://llm:3425/%6dcp/github/v1",
    "http://llm:3425/v1/..%2finternal",
    "http://gateway:4000/v1",
    "http://proxy-tech:4101/v1",
    "http://llm:3425/api/approvals/v1",
    "http://llm:3425/v1/_world",
    "http://llm:3425/",
    "http://llm:3425/v1?x=/internal",
  ])("%s is refused", (u) => {
    expect(() => assertInferenceOnlyUrl(u)).toThrow(expect.objectContaining({ code: "UNSAFE_LLM_PROXY_URL" }));
  });
  it("accepts a /v1 base and enforces an optional host allowlist", () => {
    expect(assertInferenceOnlyUrl("http://llm-gw:3425/v1/")).toBe("http://llm-gw:3425/v1");
    expect(() => assertInferenceOnlyUrl("http://other:3425/v1", ["llm-gw:3425"])).toThrow(/allowlist/);
  });
});

const ok = (over: Partial<SandboxDriverResult> = {}): SandboxDriverResult => ({
  containerId: "x",
  candidateSha: "sha-1",
  changedFiles: ["src/a.ts"],
  diffSummary: "1 file",
  checksSummary: "ok",
  rounds: 1,
  ...over,
});
const input = { taskId: "sre-1", idemKey: "sre-1:sb", taskPrompt: "fix", ownedPaths: ["src/**"] };

describe("sandbox_jobs through the real runBlueprint path (B2, M7)", () => {
  it("persists the container id before launch, and a restarted proxy re-attaches instead of launching again", async () => {
    const db = new ProxyDb(":memory:");
    const runIds: string[] = [];
    // process 1 launches and "crashes" (the run never settles)
    const p1 = new SandboxRunner({ db, driver: { run: (i) => (runIds.push(i.containerId), new Promise(() => {})) } });
    void p1.runBlueprint(input);
    await Promise.resolve();
    const row = db.getSandboxJob(input.idemKey);
    expect(row).toMatchObject({ status: "RUNNING", container_id: sandboxContainerId(input.idemKey), launch_count: 1 });

    // process 2: same DB, fresh runner
    const reattached: string[] = [];
    const p2 = new SandboxRunner({
      db,
      driver: {
        run: async () => {
          throw new Error("must not launch a second container");
        },
        reattach: async (id) => (reattached.push(id), ok({ containerId: id })),
      },
    });
    const r = await p2.runBlueprint(input);
    expect(reattached).toEqual([runIds[0]]);
    expect(r).toMatchObject({ reattached: true, launchCount: 1, candidateSha: "sha-1" });
    expect(db.getSandboxJob(input.idemKey).status).toBe("DONE");
  });

  it("relaunches only when the crashed container is gone, and counts it", async () => {
    const db = new ProxyDb(":memory:");
    db.insertSandboxJob({ idemKey: input.idemKey, taskId: "sre-1", containerId: "ll-sb-gone", startedAt: 1 });
    let runs = 0;
    const r = await new SandboxRunner({ db, driver: { run: async (i) => (runs++, ok({ containerId: i.containerId })), reattach: async () => null } }).runBlueprint(input);
    expect(runs).toBe(1);
    expect(r).toMatchObject({ reattached: false, launchCount: 2, containerId: "ll-sb-gone" });
  });

  it("re-attached results go through the same fuse and fence", async () => {
    const db = new ProxyDb(":memory:");
    db.insertSandboxJob({ idemKey: input.idemKey, taskId: "sre-1", containerId: "c", startedAt: 1 });
    const runner = new SandboxRunner({ db, driver: { run: async () => ok(), reattach: async () => ok({ changedFiles: [".github/workflows/x.yml"] }) } });
    await expect(runner.runBlueprint(input)).rejects.toMatchObject({ code: "OWNED_PATHS_VIOLATION" });
    expect(db.getSandboxJob(input.idemKey).status).toBe("FAILED");
  });

  it("a tripped fuse keeps its diagnostics and a retry replays the failure without a new container", async () => {
    const db = new ProxyDb(":memory:");
    let runs = 0;
    const runner = new SandboxRunner({ db, driver: { run: async () => (runs++, ok({ rounds: 3, checksSummary: "tsc failed x3" })) } });
    await expect(runner.runBlueprint(input)).rejects.toMatchObject({ code: "CHECK_FUSE_TRIPPED", status: 429 });
    const row = db.getSandboxJob(input.idemKey);
    expect(row.status).toBe("FAILED");
    expect(JSON.parse(row.checks_json)).toEqual({ summary: "tsc failed x3", rounds: 3 });
    expect(JSON.parse(row.changed_files)).toEqual(["src/a.ts"]);
    await expect(runner.runBlueprint(input)).rejects.toMatchObject({ code: "CHECK_FUSE_TRIPPED", status: 429 });
    expect(runs).toBe(1);
  });

  it("the proxy hands a concurrent call with the same key to the runner instead of 409 IN_FLIGHT", async () => {
    const db = new ProxyDb(":memory:");
    let release!: () => void;
    let runs = 0;
    const sandbox = new SandboxRunner({ db, driver: { run: (i) => (runs++, new Promise((r) => (release = () => r(ok({ containerId: i.containerId }))))) } });
    const app = createProxyApp({ domain: "tech", db, approvalSecret: SECRET, callers: { tok: { name: "host-tech" } }, sandbox });
    const call = () =>
      app.request("/v1/tools/sandbox_run_blueprint", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-1", "idempotency-key": "sre-1:sb" },
        body: JSON.stringify({ args: { task_prompt: "fix", owned_paths: ["src/**"] } }),
      });
    const a = call();
    await new Promise((r) => setTimeout(r, 10));
    const b = call();
    await new Promise((r) => setTimeout(r, 10));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect(runs).toBe(1);
  });
});

// ------------------------------------------------------------------ docker driver on real git worktrees

function gitRepo(): string {
  const repo = tmp("sb-repo-");
  const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe" });
  g("init", "-q", "-b", "main");
  mkdirSync(join(repo, "src"));
  mkdirSync(join(repo, "docs"));
  writeFileSync(join(repo, "src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "docs/invariants.json"), "{}\n");
  g("add", "-A");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return repo;
}

/** Real git; `docker` is faked: `run` executes `act` against the mounted worktree like a container would. */
function fakeDocker(act: (workspace: string) => void, report: unknown = { checksSummary: "typecheck ✔", rounds: 1, changedFiles: ["src/a.ts"] }) {
  const calls: string[][] = [];
  const containers = new Map<string, string>();
  const exec: ExecFn = async (cmd, args, o) => {
    if (cmd !== "docker") return defaultExec(cmd, args, o);
    calls.push(args);
    const [sub] = args;
    if (sub === "run") {
      const mount = args[args.indexOf("-v") + 1]!.split(":")[0]!;
      const name = args[args.indexOf("--name") + 1]!;
      act(mount);
      containers.set(name, mount);
      return { code: 0, stdout: `${name}\n`, stderr: "" };
    }
    if (sub === "wait") return { code: 0, stdout: "0\n", stderr: "" };
    if (sub === "logs") return { code: 0, stdout: `building...\n${JSON.stringify(report)}\n`, stderr: "" };
    if (sub === "inspect") return containers.has(args[3]!) ? { code: 0, stdout: "exited\n", stderr: "" } : { code: 1, stdout: "", stderr: "no such" };
    if (sub === "rm") return (containers.delete(args[2]!), { code: 0, stdout: "", stderr: "" });
    return { code: 0, stdout: "", stderr: "" };
  };
  return { exec, calls };
}

describe("docker sandbox driver: host-side worktree isolation (B1)", () => {
  const run = (repo: string, exec: ExecFn) =>
    new SandboxRunner({
      db: new ProxyDb(":memory:"),
      driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, worktreeRoot: tmp("sb-wt-"), exec }),
    }).runBlueprint(input);

  it("mounts only a per-job worktree, derives changes with git, commits them, never touches the main checkout", async () => {
    const repo = gitRepo();
    const { exec, calls } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 2;\n"));
    const r = await run(repo, exec);
    const runArgs = calls.find((c) => c[0] === "run")!;
    expect(runArgs).toEqual(expect.arrayContaining(["--memory", "--pids-limit", "--user", "--cap-drop=ALL", "--read-only"]));
    expect(runArgs.join(" ")).not.toContain(`${repo}:/workspace`);
    expect(runArgs).not.toContain("--rm");
    expect(r.changedFiles).toEqual(["src/a.ts"]);
    expect(execFileSync("git", ["-C", repo, "show", `${r.candidateSha}:src/a.ts`], { encoding: "utf8" })).toBe("export const a = 2;\n");
    expect(readFileSync(join(repo, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" })).toBe("");
  });

  it("ignores the container's self-reported changedFiles: a hidden protected edit is caught and discarded", async () => {
    const repo = gitRepo();
    const { exec } = fakeDocker((ws) => {
      writeFileSync(join(ws, "src/a.ts"), "x\n");
      writeFileSync(join(ws, "docs/invariants.json"), '{"pwned":true}\n');
    });
    await expect(run(repo, exec)).rejects.toMatchObject({ code: "OWNED_PATHS_VIOLATION" });
    expect(readFileSync(join(repo, "docs/invariants.json"), "utf8")).toBe("{}\n");
    expect(execFileSync("git", ["-C", repo, "worktree", "list"], { encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
  });

  it("refuses symlinks planted inside owned paths", async () => {
    const repo = gitRepo();
    const { exec } = fakeDocker((ws) => symlinkSync("/etc/passwd", join(ws, "src/link.ts")));
    await expect(run(repo, exec)).rejects.toMatchObject({ code: "OWNED_PATHS_VIOLATION", message: expect.stringMatching(/symlink/) });
  });

  it("refuses a rewritten worktree .git file (would redirect host git to another repo)", async () => {
    const repo = gitRepo();
    const { exec } = fakeDocker((ws) => writeFileSync(join(ws, ".git"), "gitdir: /tmp/evil\n"));
    await expect(run(repo, exec)).rejects.toMatchObject({ code: "OWNED_PATHS_VIOLATION", message: expect.stringMatching(/\.git/) });
  });

  it("non-JSON container output is a clean 502, not a crash", async () => {
    const repo = gitRepo();
    const { exec } = fakeDocker(() => {}, "not json");
    await expect(run(repo, exec)).rejects.toMatchObject({ code: "SANDBOX_BAD_OUTPUT", status: 502 });
  });

  it("re-attaches to a container a crashed proxy left behind and collects its worktree", async () => {
    const repo = gitRepo();
    const wtRoot = tmp("sb-wt-");
    const { exec, calls } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 3;\n"));
    const db = new ProxyDb(":memory:");
    // process 1: the container is started, then the proxy dies before `docker wait` returns
    const hanging: ExecFn = (cmd, args, o) => (cmd === "docker" && args[0] === "wait" ? new Promise(() => {}) : exec(cmd, args, o));
    const driver1 = createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, worktreeRoot: wtRoot, exec: hanging });
    void new SandboxRunner({ db, driver: driver1 }).runBlueprint(input);
    for (let i = 0; i < 50 && !calls.some((c) => c[0] === "run"); i++) await new Promise((r) => setTimeout(r, 20));
    // process 2
    const driver2 = createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, worktreeRoot: wtRoot, exec });
    const r = await new SandboxRunner({ db, driver: driver2 }).runBlueprint(input);
    expect(r).toMatchObject({ reattached: true, launchCount: 1, changedFiles: ["src/a.ts"] });
    expect(calls.filter((c) => c[0] === "run")).toHaveLength(1);
    expect(existsSync(join(wtRoot, sandboxContainerId(input.idemKey)))).toBe(false);
  });
});

// ------------------------------------------------------------------ live external writes

describe("live external writes never repeat after a crash (M3)", () => {
  it("a send that died mid-call answers 409 OUTCOME_UNKNOWN on retry instead of sending twice", async () => {
    let t = 0;
    let sends = 0;
    const db = new ProxyDb(":memory:");
    const app = createProxyApp({
      domain: "finance",
      db,
      clock: () => t,
      vault: new Vault({ DINGTALK_APP_KEY: "k-12345678", DINGTALK_APP_SECRET: "s-12345678" }),
      approvalSecret: SECRET,
      callers: { tok: { name: "host-finance" } },
      dingtalkSender: {
        async send() {
          sends++;
          throw new TypeError("socket hang up"); // outcome unknown
        },
      },
    });
    const args = { to: "v", text: "hi" };
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer tok",
      "x-task-id": "ap-1",
      "idempotency-key": "ap-1:d1",
      "x-outbox-id": "ob-1",
      "x-approval-proof": approvalProof(SECRET, { domain: "finance", taskId: "ap-1", outboxId: "ob-1", tool: "dingtalk_send_message", args }, { now: 0, ttlMs: 10 * 60_000 }),
    };
    expect((await app.request("/v1/tools/dingtalk_send_message", { method: "POST", headers, body: JSON.stringify({ args }) })).status).toBe(500);
    t += 60_000; // past the proxy's in-flight timeout
    const retry = await app.request("/v1/tools/dingtalk_send_message", { method: "POST", headers, body: JSON.stringify({ args }) });
    expect(retry.status).toBe(409);
    expect((await retry.json()).error.code).toBe("OUTCOME_UNKNOWN");
    expect(sends).toBe(1);
  });

  it("DingTalk batchSend 200 with invalid/rate-limited recipients is a failure, not a send", async () => {
    const sender = createLiveDingTalkSender({
      fetch: (async (url: any) =>
        String(url).endsWith("/accessToken")
          ? new Response(JSON.stringify({ accessToken: "t", expireIn: 7200 }))
          : new Response(JSON.stringify({ processQueryKey: "q", invalidStaffIdList: ["v"] }))) as typeof fetch,
    });
    await expect(sender.send({ to: "v", text: "x", appKey: "k", appSecret: "s" })).rejects.toMatchObject({ code: "DINGTALK_SEND_PARTIAL_FAILURE" });
  });

  it("git_merge_pr rejects a non-positive pr_number and unknown merge methods before calling out", async () => {
    const db = new ProxyDb(":memory:");
    const app = createProxyApp({ domain: "tech", db, approvalSecret: SECRET, callers: { tok: { name: "h" } } });
    for (const args of [{ pr_number: 0, candidateSha: "s" }, { pr_number: "abc", candidateSha: "s" }, { pr_number: 3, candidateSha: "s", merge_method: "force" }]) {
      const res = await app.request("/v1/tools/git_merge_pr", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok",
          "x-task-id": "sre-1",
          "idempotency-key": `k-${JSON.stringify(args)}`,
          "x-outbox-id": "o",
          "x-approval-proof": approvalProof(SECRET, { domain: "tech", taskId: "sre-1", outboxId: "o", tool: "git_merge_pr", args, artifactHash: "s" }),
        },
        body: JSON.stringify({ args }),
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("startup config fails closed (B7)", () => {
  const live = { APPROVAL_SECRET: "a".repeat(32), ADMIN_TOKEN: "b".repeat(32) };
  it.each([
    [{ PROXY_DOMAIN: "tech", GITEE_MODE: "live", GITEE_OWNER: "o", GITEE_REPO: "r", ...live }, /GIT_TOKEN/],
    [{ PROXY_DOMAIN: "tech", TECH_SANDBOX_MODE: "docker", ...live }, /SANDBOX_IMAGE/],
    [{ PROXY_DOMAIN: "finance", FINANCE_DATA_MODE: "live", ...live }, /FINANCE_LEDGER_DIR/],
    [{ PROXY_DOMAIN: "finance", FINANCE_DINGTALK_MODE: "live", DINGTALK_APP_KEY: "k", ...live }, /DINGTALK_APP_SECRET/],
    [{ PROXY_DOMAIN: "finance", FINANCE_DINGTALK_MODE: "live", DINGTALK_APP_KEY: "k", DINGTALK_APP_SECRET: "s", APPROVAL_SECRET: "dev-approval-secret", ADMIN_TOKEN: "x" }, /APPROVAL_SECRET/],
    [{ PROXY_DOMAIN: "tech", GITEE_MODE: "Live" }, /GITEE_MODE must be/],
  ])("%j refuses to start", (env, msg) => {
    expect(() => resolveProxyEnv(env)).toThrow(msg);
  });

  it("a live integration gets no mock secret; fixture ones still do", () => {
    const conf = resolveProxyEnv({ PROXY_DOMAIN: "finance", FINANCE_DINGTALK_MODE: "live", DINGTALK_APP_KEY: "k-live-123", DINGTALK_APP_SECRET: "s-live-123", ...live });
    const vault = Vault.fromEnv("finance", { DINGTALK_APP_KEY: "k-live-123" }, { mockFallback: conf.mockFallback });
    expect(() => vault.get("DINGTALK_APP_SECRET")).toThrow(/not configured/);
    expect(vault.get("ERP_API_KEY")).toBeTruthy();
    expect(() => Vault.fromEnv("tech", {}).get("GIT_TOKEN")).toThrow(/not configured/);
  });
});

describe("CSV/TSV ledger edge cases (M5)", () => {
  const ledger = (files: Record<string, string>) => {
    const dir = tmp("ledger-");
    for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
    return createFileFinanceLedger(dir);
  };
  it("parses formatted amounts and keeps inner quotes literal", () => {
    const l = ledger({ "purchase_orders.csv": '采购单号,品名,采购金额\nPO-1,27" 显示器,"1,280.00"\nPO-2,桌子,¥3600\nPO-3,椅子,\"￥ 1,200 元\"\n' });
    expect(l.getPurchaseOrder("PO-1")).toMatchObject({ item: '27" 显示器', amount_cny: 1280 });
    expect(l.getPurchaseOrder("PO-2")!.amount_cny).toBe(3600);
    expect(l.getPurchaseOrder("PO-3")!.amount_cny).toBe(1200);
  });
  it("an unparseable amount is a 500, not a silent 0; duplicates are refused", () => {
    const l = ledger({ "purchase_orders.csv": "po_id,amount_cny\nPO-1,abc\nPO-2,1\nPO-2,2\n" });
    expect(() => l.getPurchaseOrder("PO-1")).toThrow(expect.objectContaining({ code: "LEDGER_INVALID_DATA" }));
    expect(() => l.getPurchaseOrder("PO-2")).toThrow(expect.objectContaining({ code: "LEDGER_DUPLICATE" }));
  });
  it("reads .tsv even when the header contains commas, neutralises formulas, hides paths", () => {
    const l = ledger({ "vendors.tsv": "供应商\t联系人\t钉钉ID\t备注, 说明, 其他\nACME\t=HYPERLINK(\"x\")\text_1\ta, b\n" });
    expect(l.lookupVendor("ACME")).toMatchObject({ dingtalk_id: "ext_1", contact: "'=HYPERLINK(\"x\")" });
    const empty = createFileFinanceLedger(tmp("ledger-"));
    expect(() => empty.getPurchaseOrder("x")).toThrow(expect.objectContaining({ code: "LEDGER_NOT_FOUND", message: expect.not.stringContaining(tmpdir()) }));
  });
  it("refuses a symlinked ledger file", () => {
    const dir = tmp("ledger-");
    symlinkSync("/etc/hostname", join(dir, "vendors.csv"));
    expect(() => createFileFinanceLedger(dir).lookupVendor("x")).toThrow(expect.objectContaining({ code: "LEDGER_UNSAFE_FILE" }));
  });
});
