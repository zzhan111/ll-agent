#!/usr/bin/env node
// End-to-end checks against a RUNNING docker compose stack started with the sandbox and e2e overlays:
//   docker compose --env-file <env> -f docker-compose.yml -f docker-compose.sandbox.yml -f docker-compose.e2e.yml up -d --build
//   node scripts/e2e-docker.mjs --env-file <env>
// Works from Linux, macOS and Windows (PowerShell/cmd) shells; needs `docker` and `git` on PATH.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { "env-file": { type: "string", default: ".env" }, gateway: { type: "string" }, console: { type: "string" }, proxy: { type: "string" } } });
const env = Object.fromEntries(
  readFileSync(values["env-file"], "utf8")
    .split(/\r?\n/)
    .filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/\s+#.*$/, "").trim()]),
);
const GW = values.gateway ?? "http://127.0.0.1:4000";
const UI = values.console ?? "http://127.0.0.1:5173";
const PROXY = values.proxy ?? "http://127.0.0.1:4101";
const repo = env.SANDBOX_REPO_HOST_DIR;
const consoleToken = (env.CONSOLE_USERS ?? "").split(",")[0]?.split(":").slice(1).join(":") || env.CONSOLE_TOKEN;

let failed = 0;
const ok = (c, m, extra = "") => {
  console.log(`${c ? "  ✓" : "  ✗"} ${m}${extra && !c ? `\n      ${extra}` : ""}`);
  if (!c) failed++;
};
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryRun = (cmd, args) => {
  try {
    return sh(cmd, args);
  } catch {
    return null;
  }
};
const sandbox = async (key, args) => {
  const r = await fetch(`${PROXY}/v1/tools/sandbox_run_blueprint`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.HOST_TOKEN_TECH}`, "x-task-id": "sre-e2e", "idempotency-key": key },
    body: JSON.stringify({ args }),
  });
  return { status: r.status, replay: r.headers.get("idempotent-replay") === "true", body: await r.json().catch(() => ({})) };
};
const run = `e2e-${Date.now()}`;

console.log("\n== docker sandbox (real daemon) ==");
const good = await sandbox(`sre-e2e:${run}:ok`, { task_prompt: `add the e2e marker (${run})`, owned_paths: ["src/**"], checks: ["syntax"] });
ok(good.status === 200, "sandbox_run_blueprint succeeded", JSON.stringify(good.body));
const res = good.body.result ?? {};
ok(JSON.stringify(res.changedFiles) === '["src/sandbox-e2e.mjs"]', "host derived the change set with git", JSON.stringify(res.changedFiles));
ok(/syntax ✔/.test(res.checksSummary ?? ""), `checks reported by the sandbox (${res.checksSummary})`);
if (repo) {
  ok(tryRun("git", ["-C", repo, "cat-file", "-e", `${res.candidateSha}^{commit}`]) !== null, `candidate commit ${String(res.candidateSha).slice(0, 12)} exists in the sandbox repo`);
  ok(tryRun("git", ["-C", repo, "rev-parse", `refs/ll-sandbox/${res.containerId}`]) === res.candidateSha, "refs/ll-sandbox/<container> points at it");
  ok(tryRun("git", ["-C", repo, "status", "--porcelain"]) === "", "the sandbox repo's working tree is untouched");
}
ok(sh("docker", ["ps", "-a", "--filter", "label=ll.sandbox=1", "--format", "{{.Names}}"]) === "", "sandbox containers are removed after the result is stored");

const again = await sandbox(`sre-e2e:${run}:ok`, { task_prompt: `add the e2e marker (${run})`, owned_paths: ["src/**"], checks: ["syntax"] });
ok(again.status === 200 && again.replay && again.body.result?.candidateSha === res.candidateSha, "same Idempotency-Key replays the stored result");

const prot = await sandbox(`sre-e2e:${run}:protected`, { task_prompt: "PROTECTED edit", owned_paths: ["**"] });
ok(prot.status === 403 && prot.body.error?.code === "OWNED_PATHS_VIOLATION", "a protected-file edit is refused by the host fence (403)", JSON.stringify(prot.body));
if (repo) ok(!sh("git", ["-C", repo, "show", "HEAD:docs/invariants.json"]).includes("pwned"), "docs/invariants.json is unchanged");

const inj = await sandbox(`sre-e2e:${run}:inject`, { task_prompt: "x", owned_paths: ["src/**"], base_ref: "--lock" });
ok(inj.status === 400 && inj.body.error?.code === "BAD_ARGS", "option-looking base_ref is refused (400)");
if (repo) ok(tryRun("git", ["-C", repo, "worktree", "list"])?.split(/\r?\n/).length === 1, "no git worktrees were created");

const proxyCtr = sh("docker", ["ps", "-q", "--filter", "label=com.docker.compose.service=proxy-tech"]).split(/\r?\n/)[0]?.trim();
if (proxyCtr) ok(sh("docker", ["exec", proxyCtr, "sh", "-c", "ls -A /tmp/ll-sandbox 2>/dev/null || true"]) === "", "proxy-tech left no scratch files (/tmp/ll-sandbox empty)");

const protoTokens = await Promise.all(
  ["toString", "constructor", "__proto__"].map(async (t) =>
    (await fetch(`${PROXY}/v1/tools/sandbox_run_blueprint`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${t}`, "x-task-id": "sre-e2e" },
      body: JSON.stringify({ args: { task_prompt: "x", owned_paths: ["src/**"] } }),
    })).status,
  ),
);
ok(protoTokens.every((s) => s === 401), `prototype member names are not host tokens (${protoTokens.join(", ")})`);

console.log("\n== orphan capacity after proxy restart (R5-M3) ==");
if (!proxyCtr) throw new Error("proxy-tech container not found");
const orphan = `ll-orphan-${run}`;
const orphanKey = `sre-e2e:${run}:after-orphan`;
const orphanArgs = { task_prompt: `add the e2e marker (${run}-after-orphan)`, owned_paths: ["src/**"], checks: ["syntax"] };
try {
  sh("docker", ["run", "-d", "--name", orphan, "--label", "ll.sandbox=1", "--network", "ll-sandbox", "--entrypoint", "node",
    env.SANDBOX_IMAGE || "ll-agent-sandbox:local", "-e", "setInterval(() => {}, 1000)"]);
  sh("docker", ["restart", proxyCtr]);
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    ready = await fetch(`${PROXY}/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
    if (!ready) await new Promise((r) => setTimeout(r, 500));
  }
  if (!ready) throw new Error("proxy-tech did not recover after restart");
  const blocked = await sandbox(orphanKey, orphanArgs);
  ok(blocked.status === 429 && blocked.body.error?.code === "SANDBOX_BUSY", "a surviving orphan blocks new work after restart", JSON.stringify(blocked));
  ok(sh("docker", ["ps", "--filter", "label=ll.sandbox=1", "--format", "{{.Names}}"]) === orphan, "the orphan stays alive and no second sandbox starts");
} finally {
  tryRun("docker", ["rm", "-f", "-v", orphan]);
}
const afterOrphan = await sandbox(orphanKey, orphanArgs);
ok(afterOrphan.status === 200 && !afterOrphan.replay, "the same idempotency key succeeds after capacity returns (429 was not cached)", JSON.stringify(afterOrphan));

const net = JSON.parse(sh("docker", ["network", "inspect", "ll-sandbox"]))[0];
ok(net.Internal === true, "the sandbox network is internal (no route out)");
const members = Object.values(net.Containers ?? {}).map((c) => c.Name);
ok(members.length === 1 && /llm-relay-sandbox/.test(members[0]), `only the LLM relay sits on it (${members.join(", ")})`);

console.log("\n== approval card facts come from the proxy ==");
const ob = `ob-e2e-${run}`;
const push = await fetch(`${GW}/internal/approvals`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${env.INTERNAL_TOKEN}` },
  body: JSON.stringify({
    domain: "tech",
    taskId: "sre-e2e",
    outbox: { id: ob, tool: "git_create_pr", args: { title: "e2e", branch: "e2e", diff: "-", candidateSha: res.candidateSha, checksSummary: "FORGED all green" }, summary: "e2e" },
  }),
});
ok(push.status === 200, "gateway accepted the approval push");
const approvals = await (await fetch(`${GW}/api/approvals?status=ALL`, { headers: { authorization: `Bearer ${consoleToken}` } })).json();
const card = approvals.find?.((a) => a.outboxId === ob)?.card?.cardData?.cardParamMap ?? {};
ok(card.affectedPaths === "src/sandbox-e2e.mjs" && /syntax ✔/.test(card.checksSummary) && !/FORGED/.test(card.checksSummary), `card shows proxy-verified checks: ${card.checksSummary}`);

console.log("\n== console bundle carries no token ==");
const html = await (await fetch(UI)).text();
const scripts = [...html.matchAll(/src="([^"]+\.js)"/g)].map((m) => m[1]);
let bundle = "";
for (const s of scripts) bundle += await (await fetch(new URL(s, UI))).text();
const secrets = [env.CONSOLE_TOKEN, ...(env.CONSOLE_USERS ?? "").split(",").map((e) => e.split(":").slice(1).join(":")), "dev-console-token"].filter(Boolean);
ok(scripts.length > 0 && secrets.every((t) => !bundle.includes(t)), `no console token in ${scripts.length} served script(s)`);
ok((await fetch(`${GW}/api/overview`)).status === 401, "the console API needs a signed-in token");

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall docker e2e checks passed");
process.exit(failed ? 1 : 0);
