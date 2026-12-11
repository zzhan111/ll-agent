import { approvalProof } from "@ll/durable-kernel";
import { constants as bufferConstants } from "node:buffer";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertInferenceOnlyUrl,
  assertOwnedPaths,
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
  const containers = new Map<string, { dir: string; base: string; state: string }>();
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
      const dir = join(root, name);
      mkdirSync(join(dir, "workspace"), { recursive: true });
      containers.set(name, { dir, base, state: "created" });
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
    if (sub === "inspect") return ok(args[2]!.includes("ll.base") ? `${c.base}\n` : `${c.state}\n`);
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
    containers.set("orphan", { dir: "unused", base: "unused", state: "running" });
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
    containers.set("crashed-created", { dir: "unused", base: "unused", state: "created" });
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
    const created = await live.createPullRequest({ title: "t", branch: "b", candidateSha: "sha-a", idemKey: "c1", now: 0, token: "t", world: db });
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
  ])("%j refuses to start", (env, msg) => {
    expect(() => resolveProxyEnv(env)).toThrow(msg);
  });

  it("GITEE_AUTO_APPROVE_PR defaults to disabled and only enables when explicitly set", () => {
    expect(resolveProxyEnv({ PROXY_DOMAIN: "tech" }).giteeAutoApprovePr).toBe(false);
    expect(resolveProxyEnv({ PROXY_DOMAIN: "tech", GITEE_AUTO_APPROVE_PR: "disabled" }).giteeAutoApprovePr).toBe(false);
    expect(resolveProxyEnv({ PROXY_DOMAIN: "tech", GITEE_AUTO_APPROVE_PR: "enabled" }).giteeAutoApprovePr).toBe(true);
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

describe("Gitee live e2e fixes: push candidate, pre-sandbox fetch, duplicate PR recovery, 405 & auto-approve", () => {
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

  it("gitRemoteAuthEnv configures non-interactive Basic auth via GIT_CONFIG_* without leaking token in args", () => {
    expect(deriveGiteeGitUrl("acme", "shop", "https://gitee.com/api/v5")).toBe("https://gitee.com/acme/shop.git");
    expect(deriveGiteeGitUrl("acme", "shop", "https://gitee.internal:8443/api/v5/")).toBe("https://gitee.internal:8443/acme/shop.git");
    const secret = "gitee_pat_super_secret_12345";
    const { env, secrets } = gitRemoteAuthEnv("https://gitee.com/acme/shop.git", secret);
    const expectedB64 = Buffer.from(`oauth2:${secret}`, "utf8").toString("base64");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GCM_INTERACTIVE).toBe("never");
    expect(env.GIT_ASKPASS).toBe("echo");
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("credential.helper");
    expect(env.GIT_CONFIG_VALUE_0).toBe("");
    expect(env.GIT_CONFIG_KEY_1).toBe("http.https://gitee.com/.extraHeader");
    expect(env.GIT_CONFIG_VALUE_1).toBe(`Authorization: Basic ${expectedB64}`);
    expect(secrets).toEqual([secret, expectedB64]);

    const custom = gitRemoteAuthEnv("https://gitee.com/acme/shop.git", secret, "bot-user");
    expect(custom.env.GIT_CONFIG_VALUE_1).toBe(`Authorization: Basic ${Buffer.from(`bot-user:${secret}`, "utf8").toString("base64")}`);
  });

  it("createPullRequest pushes candidateSha to remote before calling POST /pulls, rejects non-fast-forward & scrubs tokens", async () => {
    const { bare, local } = bareAndClone();
    const { exec: dkExec } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 42;\n"));
    const sb = await new SandboxRunner({
      db: new ProxyDb(":memory:"),
      log: () => {},
      driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: local, scratchDir: tmp("sb-scratch-"), exec: dkExec }),
    }).runBlueprint({ ...input, baseRef: "main" });

    // Confirm candidateSha is only in local refs/ll-sandbox/* and not yet in bare remote
    expect(git(bare, ["branch", "--list", "ll/fix-42"])).toBe("");

    let pushedBeforePost = false;
    const db = new ProxyDb(":memory:");
    const gitee = createLiveGiteeAdapter({
      owner: "acme",
      repo: "shop",
      repoRoot: local,
      remoteUrl: bare,
      fetch: (async (url: any, init: any) => {
        if ((init?.method ?? "GET") === "POST" && String(url).endsWith("/pulls")) {
          const remoteSha = git(bare, ["rev-parse", "refs/heads/ll/fix-42"]);
          pushedBeforePost = remoteSha === sb.candidateSha;
          return new Response(
            JSON.stringify({ number: 7, html_url: "https://gitee.com/acme/shop/pulls/7", head: { ref: "ll/fix-42", sha: remoteSha } }),
            { status: 201 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    const pr = await gitee.createPullRequest({
      title: "fix 42",
      branch: "ll/fix-42",
      base: "main",
      candidateSha: sb.candidateSha,
      idemKey: "k-push-1",
      now: 1,
      token: "secret-tok-xyz",
      world: db,
    });
    expect(pushedBeforePost).toBe(true);
    expect(pr).toMatchObject({ number: 7, candidateSha: sb.candidateSha, headSha: sb.candidateSha, headShaMatches: true });

    // Non-force push refuses a divergent commit on the same branch with 409 (and does not call Gitee)
    const { exec: dkExec2 } = fakeDocker((ws) => writeFileSync(join(ws, "src/a.ts"), "export const a = 99;\n"));
    const sb2 = await new SandboxRunner({
      db: new ProxyDb(":memory:"),
      log: () => {},
      driver: createDockerSandboxDriver({ image: "sb:1", repoRoot: local, scratchDir: tmp("sb-scratch-"), exec: dkExec2 }),
    }).runBlueprint({ ...input, idemKey: "sre-1:sb2", baseRef: "main" });
    let postCalled = false;
    const giteeNoForce = createLiveGiteeAdapter({
      owner: "acme",
      repo: "shop",
      repoRoot: local,
      remoteUrl: bare,
      fetch: (async () => {
        postCalled = true;
        return new Response("{}", { status: 201 });
      }) as typeof fetch,
    });
    await expect(
      giteeNoForce.createPullRequest({
        title: "divergent",
        branch: "ll/fix-42",
        base: "main",
        candidateSha: sb2.candidateSha,
        idemKey: "k-push-2",
        now: 2,
        token: "secret-tok-xyz",
        world: db,
      }),
    ).rejects.toMatchObject({ code: "GIT_PUSH_REJECTED", status: 409 });
    expect(postCalled).toBe(false);

    // Missing candidate commit -> 400; branch === base -> 400
    await expect(
      giteeNoForce.createPullRequest({
        title: "missing",
        branch: "ll/missing",
        base: "main",
        candidateSha: "deadbeef1234567890",
        idemKey: "k-push-3",
        now: 3,
        token: "secret-tok-xyz",
        world: db,
      }),
    ).rejects.toMatchObject({ code: "CANDIDATE_NOT_FOUND", status: 400 });
    await expect(
      giteeNoForce.createPullRequest({
        title: "same branch",
        branch: "main",
        base: "main",
        candidateSha: sb.candidateSha,
        idemKey: "k-push-4",
        now: 4,
        token: "secret-tok-xyz",
        world: db,
      }),
    ).rejects.toMatchObject({ code: "BAD_ARGS", status: 400 });

    // Token and base64 credential are never in CLI args or error messages on push failure
    const secret = "pat_never_leak_987654";
    const b64 = Buffer.from(`oauth2:${secret}`, "utf8").toString("base64");
    const seenArgs: string[][] = [];
    const giteeLeakCheck = createLiveGiteeAdapter({
      owner: "acme",
      repo: "shop",
      repoRoot: local,
      remoteUrl: "https://gitee.com/acme/shop.git",
      exec: async (cmd, args, opts) => {
        seenArgs.push([cmd, ...args]);
        if (args.includes("rev-parse")) return { code: 0, stdout: `${sb.candidateSha}\n`, stderr: "", raw: Buffer.alloc(0), timedOut: false };
        expect(opts?.env?.GIT_CONFIG_VALUE_1).toBe(`Authorization: Basic ${b64}`);
        return { code: 128, stdout: "", stderr: `fatal: auth failed for ${secret} header ${b64}`, raw: Buffer.alloc(0), timedOut: false };
      },
      fetch: (async () => new Response("{}", { status: 201 })) as typeof fetch,
    });
    const err = await giteeLeakCheck
      .createPullRequest({
        title: "leak check",
        branch: "ll/leak",
        base: "main",
        candidateSha: sb.candidateSha,
        idemKey: "k-push-5",
        now: 5,
        token: secret,
        world: db,
      })
      .catch((e) => e);
    expect(err).toMatchObject({ code: "GIT_PUSH_FAILED", status: 502 });
    expect(err.message).not.toContain(secret);
    expect(err.message).not.toContain(b64);
    expect(seenArgs.flat().join(" ")).not.toContain(secret);
    expect(seenArgs.flat().join(" ")).not.toContain(b64);
  });

  it("DockerSandboxDriver fetches latest remote commits before branching without touching the local working tree", async () => {
    const { bare, local } = bareAndClone();
    // Push a newer commit from a second clone so `local` is behind `origin/main`
    const other = tmp("other-clone-");
    execFileSync("git", ["clone", bare, other]);
    writeFileSync(join(other, "src/a.ts"), "export const a = 100;\n");
    git(other, ["add", "-A"]);
    git(other, ["commit", "-qm", "upstream update"]);
    git(other, ["push", "origin", "main"]);
    const upstreamSha = git(other, ["rev-parse", "HEAD"]);
    const localHeadBefore = git(local, ["rev-parse", "HEAD"]);
    expect(upstreamSha).not.toBe(localHeadBefore);

    // Run with explicit baseRef="main" AND with default baseRef=undefined: both must branch from upstreamSha
    for (const [idx, baseRef] of [["1", "main"], ["2", undefined]] as const) {
      const { exec: dkExec } = fakeDocker((ws) => {
        // Container must receive the fetched upstream content, not the stale local checkout
        expect(readFileSync(join(ws, "src/a.ts"), "utf8")).toBe("export const a = 100;\n");
        writeFileSync(join(ws, "src/a.ts"), `export const a = 10${idx};\n`);
      });
      const r = await new SandboxRunner({
        db: new ProxyDb(":memory:"),
        log: () => {},
        driver: createDockerSandboxDriver({
          image: "sb:1",
          repoRoot: local,
          scratchDir: tmp("sb-scratch-"),
          exec: dkExec,
          remoteSync: { remoteUrl: bare, getToken: () => "tok-sync" },
        }),
      }).runBlueprint({ ...input, idemKey: `sre-sync-${idx}`, baseRef });
      expect(r.baseSha).toBe(upstreamSha);
      expect(git(local, ["rev-parse", `${r.candidateSha}^`])).toBe(upstreamSha);
      // Local checkout working tree & HEAD stayed completely untouched
      expect(git(local, ["rev-parse", "HEAD"])).toBe(localHeadBefore);
      expect(readFileSync(join(local, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
      expect(git(local, ["status", "--porcelain"])).toBe("");
    }

    // Fetch failure returns 502 and scrubs secrets from stderr
    const secret = "sync_secret_token_555";
    const b64 = Buffer.from(`oauth2:${secret}`, "utf8").toString("base64");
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
            return { code: 128, stdout: "", stderr: `fatal: could not read ${secret} ${b64}`, raw: Buffer.alloc(0), timedOut: false };
          }
          return defaultExec(cmd, args);
        },
      }),
    })
      .runBlueprint({ ...input, idemKey: "sre-sync-fail" })
      .catch((e) => e);
    expect(failErr).toMatchObject({ code: "SANDBOX_HOST_ERROR", status: 502, retryable: true });
    expect(failErr.message).not.toContain(secret);
    expect(failErr.message).not.toContain(b64);
  });

  it("duplicate PR 400 returns the existing open PR; genuine 400 returns 400 and abandons external intent", async () => {
    const db = new ProxyDb(":memory:");
    let existingPrs: any[] = [
      { number: 19, state: "open", html_url: "https://gitee.com/acme/shop/pulls/19", head: { ref: "ll/fix-1", sha: "sha-existing" }, base: { ref: "master" } },
    ];
    const gitee = createLiveGiteeAdapter({
      owner: "acme",
      repo: "shop",
      apiBase: "https://gitee.internal/api/v5",
      fetch: (async (url: any, init: any) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST" && String(url).endsWith("/pulls")) {
          return new Response(JSON.stringify({ message: "已存在相同源分支、目标分支的 Pull Request #19" }), { status: 400 });
        }
        if (method === "GET" && String(url).includes("/pulls?")) {
          return new Response(JSON.stringify(existingPrs), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const app = createProxyApp({ domain: "tech", db, approvalSecret: SECRET, callers: { tok: { name: "host-tech" } }, gitee });
    const createArgs = { title: "fix", branch: "ll/fix-1", base: "master", diff: "d", candidateSha: "sha-existing" };
    const proof = approvalProof(SECRET, {
      domain: "tech", taskId: "sre-dup", outboxId: "ob-dup", tool: "git_create_pr", args: createArgs, artifactHash: "sha-existing",
    });

    // Even with a fresh Idempotency-Key (simulating lost proxy idempotency state), existing open PR is recovered cleanly
    const rRecovered = await app.request("/v1/tools/git_create_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-dup",
        "idempotency-key": "sre-dup:fresh-key", "x-outbox-id": "ob-dup", "x-approval-proof": proof,
      },
      body: JSON.stringify({ args: createArgs }),
    });
    expect(rRecovered.status).toBe(200);
    expect((await rRecovered.json()).result).toMatchObject({
      number: 19, url: "https://gitee.com/acme/shop/pulls/19", headSha: "sha-existing", candidateSha: "sha-existing", headShaMatches: true,
    });

    // Genuine 400 (no existing open PR) returns 400 with Gitee reason and does not lock external_intents into unknown
    existingPrs = [];
    const rBad = await app.request("/v1/tools/git_create_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-dup",
        "idempotency-key": "sre-dup:bad-400", "x-outbox-id": "ob-dup", "x-approval-proof": proof,
      },
      body: JSON.stringify({ args: createArgs }),
    });
    expect(rBad.status).toBe(400);
    expect((await rBad.json()).error.message).toContain("已存在相同源分支、目标分支的 Pull Request");
    expect(db.beginExternal("sre-dup:bad-400", 0).kind).toBe("fresh");
  });

  it("merge 405 preserves Gitee reason & abandons intent; opt-in autoApprovePr calls /review & /test before merge", async () => {
    const db = new ProxyDb(":memory:");
    const calls: { method: string; url: string; body?: string }[] = [];
    let prPayload: any = { number: 21, state: "open", head: { sha: "sha-ok" }, assignees_number: 1, testers_number: 1 };
    let reviewed = false;
    let tested = false;

    const fakeGiteeFetch = (async (url: any, init: any) => {
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url: String(url), body: typeof init?.body === "string" ? init.body : undefined });
      if (method === "GET" && String(url).endsWith("/pulls/21")) {
        return new Response(JSON.stringify(prPayload), { status: 200 });
      }
      if (method === "POST" && String(url).endsWith("/pulls/21/review")) {
        reviewed = true;
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && String(url).endsWith("/pulls/21/test")) {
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

    const mergeArgs = { pr_number: 21, candidateSha: "sha-ok" };
    const proof = approvalProof(SECRET, {
      domain: "tech", taskId: "sre-m", outboxId: "ob-m", tool: "git_merge_pr", args: mergeArgs, artifactHash: "sha-ok",
    });

    // 1. Default (autoApprovePr=false): 405 preserves Gitee reason, does not call /review or /test, and abandons intent
    const appDefault = createProxyApp({
      domain: "tech",
      db,
      approvalSecret: SECRET,
      callers: { tok: { name: "host-tech" } },
      gitee: createLiveGiteeAdapter({ owner: "acme", repo: "shop", apiBase: "https://gitee.internal/api/v5", fetch: fakeGiteeFetch }),
    });
    const r405 = await appDefault.request("/v1/tools/git_merge_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-m",
        "idempotency-key": "sre-m:405", "x-outbox-id": "ob-m", "x-approval-proof": proof,
      },
      body: JSON.stringify({ args: mergeArgs }),
    });
    expect(r405.status).toBe(405);
    expect((await r405.json()).error.message).toContain("此 Pull Request 未通过设置的审查");
    expect(calls.map((c) => `${c.method} ${c.url.split("/pulls/21")[1]}`)).toEqual(["GET ", "PUT /merge"]);
    expect(db.beginExternal("sre-m:405", 0).kind).toBe("fresh");

    // 2. With autoApprovePr=true: head mismatch still fails BEFORE calling /review or /test
    calls.length = 0;
    prPayload = { number: 21, state: "open", head: { sha: "sha-tampered" }, assignees_number: 1, testers_number: 1 };
    const appAuto = createProxyApp({
      domain: "tech",
      db,
      approvalSecret: SECRET,
      callers: { tok: { name: "host-tech" } },
      gitee: createLiveGiteeAdapter({ owner: "acme", repo: "shop", apiBase: "https://gitee.internal/api/v5", fetch: fakeGiteeFetch, autoApprovePr: true }),
    });
    const rMismatch = await appAuto.request("/v1/tools/git_merge_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-m",
        "idempotency-key": "sre-m:mismatch", "x-outbox-id": "ob-m", "x-approval-proof": proof,
      },
      body: JSON.stringify({ args: mergeArgs }),
    });
    expect(rMismatch.status).toBe(409);
    expect(calls.map((c) => `${c.method} ${c.url.split("/pulls/21")[1]}`)).toEqual(["GET "]);

    // 3. Matching head + autoApprovePr=true: calls /review and /test with {"force":false}, then /merge
    calls.length = 0;
    prPayload = { number: 21, state: "open", head: { sha: "sha-ok" }, assignees_number: 1, testers_number: 1 };
    const rAutoOk = await appAuto.request("/v1/tools/git_merge_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-m",
        "idempotency-key": "sre-m:auto-ok", "x-outbox-id": "ob-m", "x-approval-proof": proof,
      },
      body: JSON.stringify({ args: mergeArgs }),
    });
    expect(rAutoOk.status).toBe(200);
    expect((await rAutoOk.json()).result).toEqual({ merged: true, prNumber: 21, candidateSha: "sha-ok" });
    expect(calls.map((c) => `${c.method} ${c.url.split("/pulls/21")[1]} ${c.body ?? ""}`.trim())).toEqual([
      "GET",
      'POST /review {"force":false}',
      'POST /test {"force":false}',
      'PUT /merge {"merge_method":"merge"}',
    ]);

    // 4. When assignees_number === 0 and testers_number === 0, skips /review and /test even with autoApprovePr=true
    calls.length = 0;
    prPayload = { number: 21, state: "open", head: { sha: "sha-ok" }, assignees_number: 0, testers_number: 0 };
    const rSkip = await appAuto.request("/v1/tools/git_merge_pr", {
      method: "POST",
      headers: {
        "content-type": "application/json", authorization: "Bearer tok", "x-task-id": "sre-m",
        "idempotency-key": "sre-m:auto-skip", "x-outbox-id": "ob-m", "x-approval-proof": proof,
      },
      body: JSON.stringify({ args: mergeArgs }),
    });
    expect(rSkip.status).toBe(200);
    expect(calls.map((c) => `${c.method} ${c.url.split("/pulls/21")[1]}`)).toEqual(["GET ", "PUT /merge"]);
  });
});
