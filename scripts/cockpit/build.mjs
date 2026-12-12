#!/usr/bin/env node
// pnpm cockpit —— 架构检查 + 各包 vitest（JSON reporter）+ 行数统计 + HTTP 边校验 → cockpit/index.html（自包含、离线可开）。
// 加 --strict 时，有红灯或 HTTP 边校验失败则退出码 1（默认只要页面生成成功就退出 0）。
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ROOT, loadInvariants, loadServices, runArchChecks, describeDetail, c } from "./lib.mjs";
import { printArchReport } from "./check-arch.mjs";
import { listSourceFiles } from "./symbol-scan.mjs";
import { renderHtml } from "./render.mjs";

const strict = process.argv.includes("--strict");
const log = (...a) => console.log(...a);

// ---------- 包 ----------
function listPackages() {
  const out = [];
  for (const group of ["packages", "apps"]) {
    for (const name of readdirSync(join(ROOT, group)).sort()) {
      const pj = join(ROOT, group, name, "package.json");
      if (!existsSync(pj)) continue;
      const pkg = JSON.parse(readFileSync(pj, "utf8"));
      out.push({ dir: `${group}/${name}`, name: pkg.name, scripts: pkg.scripts ?? {} });
    }
  }
  return out;
}

function countSrc(dir) {
  const files = listSourceFiles(ROOT, [`${dir}/src`]);
  let lines = 0;
  for (const f of files) {
    const t = readFileSync(join(ROOT, f), "utf8");
    lines += t.length === 0 ? 0 : t.split("\n").length - (t.endsWith("\n") ? 1 : 0);
  }
  return { files: files.length, lines };
}

function runVitest(pkg, tmp) {
  const usesVitest = /\bvitest\b/.test(pkg.scripts.test ?? "");
  if (!usesVitest) return Promise.resolve({ ran: false, reason: pkg.scripts.test ? `test 脚本不是 vitest：${pkg.scripts.test}` : "没有 test 脚本", total: 0, passed: 0, failed: 0, skipped: 0, files: 0, assertions: [] });
  const bin = join(ROOT, pkg.dir, "node_modules", ".bin", "vitest");
  const outFile = join(tmp, pkg.name.replace(/[^a-z0-9]+/gi, "_") + ".json");
  return new Promise((resolve) => {
    // JSON goes to the file; the default reporter's text (hook errors, unhandled rejections) is kept for failure logs.
    const p = spawn(bin, ["run", "--reporter=json", `--outputFile.json=${outFile}`, "--reporter=default"], { cwd: join(ROOT, pkg.dir), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1", CI: "1" } });
    let err = "";
    let out = "";
    const keep = (buf, d) => (buf + d).slice(-20_000);
    p.stdout.on("data", (d) => (out = keep(out, d)));
    p.stderr.on("data", (d) => (err = keep(err, d)));
    p.on("close", (code) => {
      const logTail = `${out}\n${err}`.trim().slice(-4000);
      if (!existsSync(outFile)) return resolve({ ran: true, exitCode: code, error: `vitest 没有产出 JSON（exit ${code}）：${err.slice(-2000)}`, total: 0, passed: 0, failed: 0, skipped: 0, files: 0, assertions: [], suiteErrors: [], logTail });
      let j;
      try {
        j = JSON.parse(readFileSync(outFile, "utf8"));
      } catch (parseErr) {
        return resolve({ ran: true, exitCode: code, error: `vitest JSON 解析失败（exit ${code}）：${String(parseErr)}`, total: 0, passed: 0, failed: 0, skipped: 0, files: 0, assertions: [], suiteErrors: [], logTail });
      }
      const assertions = (j.testResults ?? []).flatMap((f) => (f.assertionResults ?? []).map((a) => ({
        fullName: a.fullName ?? [...(a.ancestorTitles ?? []), a.title].join(" "),
        status: a.status, file: f.name.replace(ROOT + "/", ""), failureMessages: a.failureMessages ?? [],
      })));
      const suiteErrors = (j.testResults ?? [])
        // Includes beforeAll/afterAll failures, which mark the file failed with an empty message and no failed assertion.
        .filter((f) => f.status === "failed" && !f.assertionResults?.some((a) => a.status === "failed"))
        .map((f) => `${f.name.replace(ROOT + "/", "")}: ${f.message || "suite failed outside any test (hook error); see vitest output below"}`);
      resolve({
        ran: true, exitCode: code, success: j.success !== false, total: j.numTotalTests ?? 0, passed: j.numPassedTests ?? 0, failed: j.numFailedTests ?? 0,
        skipped: (j.numPendingTests ?? 0) + (j.numTodoTests ?? 0), files: (j.testResults ?? []).length, assertions,
        suiteErrors, logTail,
      });
    });
  });
}

// ---------- HTTP 边校验 ----------
function checkHttpEdges(services) {
  const ids = new Set(services.nodes.map((n) => n.id));
  return services.httpEdges.map((e) => {
    const problems = [];
    if (!ids.has(e.from)) problems.push(`起点节点 ${e.from} 不存在`);
    if (!ids.has(e.to)) problems.push(`终点节点 ${e.to} 不存在`);
    if (!e.evidence?.length) problems.push("没有给出任何代码依据");
    const evidence = (e.evidence ?? []).map((ev) => {
      const p = join(ROOT, ev.file);
      if (!existsSync(p)) return { ...ev, ok: false, why: "文件不存在" };
      const text = readFileSync(p, "utf8");
      const m = new RegExp(ev.pattern, "m").exec(text);
      if (!m) return { ...ev, ok: false, why: "代码里找不到匹配" };
      const line = text.slice(0, m.index).split("\n").length;
      return { ...ev, ok: true, line, snippet: text.split("\n")[line - 1].trim().slice(0, 140) };
    });
    for (const ev of evidence) if (!ev.ok) problems.push(`${ev.file}：${ev.why}（/${ev.pattern}/）`);
    return { ...e, evidence, ok: problems.length === 0, problems };
  });
}

// ---------- import 边（包级聚合） ----------
const pkgOf = (p) => (/^(apps|packages)\/[^/]+\//.test(p) ? p.split("/").slice(0, 2).join("/") : null);
function importEdges(dcJson) {
  const prod = new Map(), test = new Map();
  for (const m of dcJson.modules) {
    const fromPkg = pkgOf(m.source);
    if (!fromPkg) continue;
    const isProd = m.source.startsWith(`${fromPkg}/src/`);
    for (const d of m.dependencies) {
      const toPkg = pkgOf(d.resolved ?? "");
      if (!toPkg || toPkg === fromPkg) continue;
      const map = isProd ? prod : test;
      const k = `${fromPkg}→${toPkg}`;
      if (!map.has(k)) map.set(k, { from: fromPkg, to: toPkg, files: new Set(), typeOnly: true });
      const e = map.get(k);
      e.files.add(m.source);
      if (!(d.dependencyTypes ?? []).includes("type-only")) e.typeOnly = false;
    }
  }
  const fin = (map) => [...map.values()].map((e) => ({ ...e, files: [...e.files].sort() }));
  return { prod: fin(prod), test: fin(test) };
}

// ---------- 主流程 ----------
const t0 = Date.now();
const invariants = loadInvariants();
const services = loadServices();
const packages = listPackages();

log(c.bold("① 架构检查"));
const arch = runArchChecks(invariants);
const archReport = printArchReport(invariants, arch);
log(archReport.text.split("\n").map((l) => "  " + l).join("\n"));

log(c.bold("\n② 各包 vitest（JSON reporter，逐包串行——kernel 的真实 SIGKILL 用例对机器负载敏感）"));
const tmp = mkdtempSync(join(tmpdir(), "cockpit-vitest-"));
const testRuns = [];
for (const p of packages) testRuns.push(await runVitest(p, tmp));
rmSync(tmp, { recursive: true, force: true });
const pkgStats = packages.map((p, i) => ({ ...p, tests: testRuns[i], src: countSrc(p.dir) }));
const hasPkgTestFailure = (t) =>
  Boolean(t.ran && (t.error || t.exitCode !== 0 || t.success === false || (t.suiteErrors?.length ?? 0) > 0 || t.failed > 0));

for (const p of pkgStats) {
  const t = p.tests;
  const suiteErrCount = t.suiteErrors?.length ?? 0;
  const status = !t.ran
    ? c.yellow(`0 个测试（${t.reason}）`)
    : t.error
      ? c.red(t.error)
      : hasPkgTestFailure(t)
        ? c.red(`${t.passed}/${t.total} 通过，${t.failed} 失败${suiteErrCount ? `，${suiteErrCount} 套件错误` : ""}${t.exitCode ? `（exit ${t.exitCode}）` : ""}`)
        : c.green(`${t.passed}/${t.total} 通过`);
  log(`  ${p.name.padEnd(20)} ${status}  ${c.dim(`src ${p.src.files} 个文件 / ${p.src.lines} 行`)}`);
  if (suiteErrCount) {
    for (const se of t.suiteErrors) log(c.red(`    [suite error] ${se.slice(0, 600)}`));
  }
  for (const a of (t.assertions ?? []).filter((x) => x.status === "failed")) {
    const detail = (a.failureMessages ?? []).join("\n").trim().slice(0, 600);
    log(c.red(`    [FAIL] ${a.file} > ${a.fullName}${detail ? `\n      ${detail.replace(/\n/g, "\n      ")}` : ""}`));
  }
  if (hasPkgTestFailure(t) && t.logTail) log(c.dim(`    ---- vitest 输出尾部 ----\n      ${t.logTail.split("\n").slice(-60).join("\n      ")}`));
}

// test 类不变量
const byPkg = Object.fromEntries(pkgStats.map((p) => [p.name, p]));
const results = arch.results;
for (const inv of invariants) {
  if (inv.type === "uncovered") { results.set(inv.id, { status: "uncovered", details: [] }); continue; }
  if (inv.type !== "test") continue;
  let status = "pass";
  const details = inv.tests.map((t) => {
    const pkg = byPkg[t.package];
    if (!pkg) { status = "fail"; return { ...t, outcome: "no-package", text: `包 ${t.package} 不存在` }; }
    if (!pkg.tests.ran || pkg.tests.error) { status = "fail"; return { ...t, outcome: "not-run", text: `${t.package} 的测试没有跑起来` }; }
    const hits = pkg.tests.assertions.filter((a) => a.fullName.includes(t.match));
    if (!hits.length) { status = "fail"; return { ...t, outcome: "unmatched", text: "映射失效：没有任何用例名包含这个子串", hits }; }
    const bad = hits.filter((h) => h.status !== "passed");
    if (bad.length) { status = "fail"; return { ...t, outcome: "failed", text: `${bad.length}/${hits.length} 个用例未通过（${[...new Set(bad.map((b) => b.status))].join("/")}）`, hits }; }
    return { ...t, outcome: "passed", text: `${hits.length} 个用例通过`, hits };
  });
  results.set(inv.id, { status, details });
}
for (const inv of invariants) if (!results.has(inv.id)) results.set(inv.id, { status: "fail", details: [{ kind: "bad-type", text: `未知类型 ${inv.type}` }] });

log(c.bold("\n③ 不变量灯"));
for (const inv of invariants) {
  const r = results.get(inv.id);
  const lamp = r.status === "pass" ? c.green("● 绿") : r.status === "fail" ? c.red("● 红") : c.yellow("● 琥珀");
  log(`  ${lamp}  ${inv.id.padEnd(4)} ${inv.title}`);
  if (inv.type === "test" && r.status === "fail") for (const d of r.details.filter((d) => d.outcome !== "passed")) log(c.red(`         ${d.package} 「${d.match}」：${d.text}`));
}

log(c.bold("\n④ HTTP 边校验（docs/services.json）"));
const http = checkHttpEdges(services);
for (const e of http) {
  if (e.ok) log(`  ${c.green("✔")} ${e.from} ⇢ ${e.to}  ${c.dim(e.label)}`);
  else log(`  ${c.red("✘ 报警")} ${e.from} ⇢ ${e.to}  ${e.label}\n${e.problems.map((p) => c.red("       " + p)).join("\n")}`);
}

const imports = importEdges(arch.dc.json);
let git = { head: "unknown", short: "unknown", branch: "unknown", dirty: false, subject: "" };
try {
  const g = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
  git = { head: g("rev-parse", "HEAD"), short: g("rev-parse", "--short", "HEAD"), branch: g("rev-parse", "--abbrev-ref", "HEAD"), dirty: g("status", "--porcelain").length > 0, subject: g("log", "-1", "--format=%s") };
} catch {}

const model = {
  generatedAt: new Date(), git, invariants, results, packages: pkgStats, services, http, imports,
  arch: { modules: arch.dc.json.summary.totalCruised, deps: arch.dc.json.summary.totalDependenciesCruised, unmapped: arch.unmapped, ruleComments: arch.dc.ruleComments },
  describeDetail,
};
mkdirSync(join(ROOT, "cockpit"), { recursive: true });
const out = join(ROOT, "cockpit", "index.html");
writeFileSync(out, renderHtml(model));

const counts = { pass: 0, fail: 0, uncovered: 0 };
for (const r of results.values()) counts[r.status]++;
const httpBad = http.filter((e) => !e.ok).length;
const totalTests = pkgStats.reduce((s, p) => s + p.tests.total, 0);
const passedTests = pkgStats.reduce((s, p) => s + p.tests.passed, 0);
const failedPkgs = pkgStats.filter((p) => hasPkgTestFailure(p.tests));
log(c.bold(`\n驾驶舱已生成：${out}`));
log(`  灯：${c.green(`绿 ${counts.pass}`)} · ${c.red(`红 ${counts.fail}`)} · ${c.yellow(`琥珀 ${counts.uncovered}`)}   测试：${passedTests}/${totalTests} 通过   HTTP 边：${http.length - httpBad}/${http.length} 有代码依据   用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (httpBad) log(c.red(`  ⚠ ${httpBad} 条声明的 HTTP 边在代码里找不到依据，雷达图上已标红`));
if (failedPkgs.length) log(c.red(`  ⚠ ${failedPkgs.length} 个包的测试存在失败或套件错误：${failedPkgs.map((p) => p.name).join(", ")}`));
process.exit(strict && (counts.fail || httpBad || failedPkgs.length) ? 1 : 0);
