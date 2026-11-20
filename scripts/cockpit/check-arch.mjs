#!/usr/bin/env node
// pnpm check:arch —— dependency-cruiser 静态规则 + 符号使用范围扫描。有违规即退出码 1。
import { loadInvariants, runArchChecks, describeDetail, c } from "./lib.mjs";

export function printArchReport(invariants, { results, unmapped, dc }) {
  const lines = [];
  const s = dc.json.summary;
  lines.push(c.bold("架构检查（dependency-cruiser 静态规则 + 符号扫描）"));
  lines.push(c.dim(`  扫描 ${s.totalCruised} 个模块、${s.totalDependenciesCruised} 条 import 依赖；规则来自 .dependency-cruiser.cjs，清单来自 docs/invariants.json`));
  lines.push("");
  let bad = 0;
  for (const inv of invariants.filter((i) => i.type === "static" || i.type === "symbol")) {
    const r = results.get(inv.id);
    const tag = inv.type === "static" ? `规则 ${inv.rules.join(", ")}` : `符号 ${inv.symbol}，允许 ${inv.allowed.join(" ")}`;
    if (r.status === "pass") {
      const extra = inv.type === "symbol" ? c.dim(`（${r.scannedFiles} 个 src 文件，合规使用 ${r.usages.length} 处）`) : "";
      lines.push(`${c.green("✔ 通过")}  ${inv.id} ${inv.title}  ${c.dim("[" + tag + "]")} ${extra}`);
    } else {
      bad += r.details.length;
      lines.push(`${c.red("✘ 违规")}  ${c.bold(inv.id + " " + inv.title)}  ${c.dim("[" + tag + "]")}`);
      for (const d of r.details) {
        const ruleLabel = d.rule ? c.yellow(`[${d.rule}] `) : "";
        lines.push(`      ${ruleLabel}${describeDetail(d)}`);
      }
      if (inv.type === "static") {
        for (const rule of inv.rules) if (dc.ruleComments[rule]) lines.push(c.dim(`      说明（${rule}）：${dc.ruleComments[rule]}`));
      } else lines.push(c.dim(`      说明：${inv.description}`));
    }
  }
  for (const v of unmapped) {
    bad++;
    lines.push(`${c.red("✘ 违规")}  ${c.bold("（未登记到不变量清单的规则）")} [${v.rule.name}] ${v.from} → ${v.to}`);
  }
  lines.push("");
  lines.push(bad ? c.red(c.bold(`✘ 架构检查失败：共 ${bad} 处违规`)) : c.green(c.bold("✔ 架构检查通过：没有违规")));
  return { text: lines.join("\n"), bad };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const invariants = loadInvariants();
    const { text, bad } = printArchReport(invariants, runArchChecks(invariants));
    console.log(text);
    process.exit(bad ? 1 : 0);
  } catch (e) {
    console.error(c.red(`✘ 架构检查无法运行：${e.message}`));
    process.exit(2);
  }
}
