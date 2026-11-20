// 驾驶舱共享逻辑：读取不变量、跑 dependency-cruiser、跑符号扫描、格式化中文输出。
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { scanSymbolRule } from "./symbol-scan.mjs";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));
export const loadInvariants = () => readJson("docs/invariants.json").invariants;
export const loadServices = () => readJson("docs/services.json");

const isTTY = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (isTTY ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const c = { red: paint(31), green: paint(32), yellow: paint(33), dim: paint(2), bold: paint(1), cyan: paint(36) };

/** 跑 depcruise CLI（JSON 输出），返回解析后的结果。 */
export function runDepcruise() {
  const bin = join(ROOT, "node_modules", ".bin", "depcruise");
  if (!existsSync(bin)) throw new Error("找不到 dependency-cruiser，请先在仓库根目录 pnpm install");
  const r = spawnSync(bin, ["apps", "packages", "--config", ".dependency-cruiser.cjs", "--output-type", "json"], {
    cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024,
  });
  if (!r.stdout?.trim()) throw new Error(`dependency-cruiser 运行失败（exit ${r.status}）：\n${r.stderr}`);
  const json = JSON.parse(r.stdout);
  const ruleNames = new Set((json.summary.ruleSetUsed?.forbidden ?? []).map((x) => x.name));
  const ruleComments = Object.fromEntries((json.summary.ruleSetUsed?.forbidden ?? []).map((x) => [x.name, x.comment ?? ""]));
  return { json, ruleNames, ruleComments, violations: json.summary.violations ?? [] };
}

/** 对 static / symbol 不变量求值。返回 { results: Map<id, {status, details[]}>, unmapped[], dc, symbols } */
export function runArchChecks(invariants = loadInvariants()) {
  const dc = runDepcruise();
  const results = new Map();
  const mappedRules = new Set();
  for (const inv of invariants.filter((i) => i.type === "static")) {
    const details = [];
    let status = "pass";
    for (const rule of inv.rules) {
      mappedRules.add(rule);
      if (!dc.ruleNames.has(rule)) {
        status = "fail";
        details.push({ kind: "missing-rule", rule, text: `规则 ${rule} 在 .dependency-cruiser.cjs 中不存在（不变量清单与规则配置脱节）` });
        continue;
      }
      for (const v of dc.violations.filter((v) => v.rule.name === rule)) {
        status = "fail";
        details.push({ kind: "violation", rule, from: v.from, to: v.to, cycle: v.cycle?.map((x) => x.name ?? x) });
      }
    }
    results.set(inv.id, { status, details });
  }
  const unmapped = dc.violations.filter((v) => !mappedRules.has(v.rule.name));

  const symbols = {};
  for (const inv of invariants.filter((i) => i.type === "symbol")) {
    const r = scanSymbolRule(ROOT, inv);
    symbols[inv.id] = r;
    results.set(inv.id, {
      status: r.violations.length ? "fail" : "pass",
      details: r.violations.map((u) => ({ ...u, usageKind: u.kind, kind: "symbol" })),
      usages: r.usages,
      scannedFiles: r.scannedFiles,
    });
  }
  return { results, unmapped, dc, symbols };
}

export function describeDetail(d) {
  if (d.kind === "missing-rule") return d.text;
  if (d.kind === "violation") {
    if (d.cycle?.length) return `循环依赖：${[d.from, ...d.cycle].join(" → ")}`;
    return `${d.from} → ${d.to}`;
  }
  if (d.kind === "symbol") return `${d.file}:${d.line}:${d.col}  [${symbolKind(d.usageKind)}] ${d.text}`;
  return JSON.stringify(d);
}
export const symbolKind = (k) => ({ import: "导入", call: "调用", reference: "引用", "re-export": "再导出", "re-export *": "整体再导出", "dynamic-import": "动态导入" })[k] ?? k;
