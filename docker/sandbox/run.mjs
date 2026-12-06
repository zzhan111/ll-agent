#!/usr/bin/env node
// Reference sandbox blueprint runner (replace with your own image as needed).
// Contract with tool-proxy: /workspace holds the base commit (owned by this uid); argv[2] is the task prompt;
// LLM_BASE_URL is the only reachable endpoint; the LAST stdout line must be a JSON report
// {"checksSummary": "...", "rounds": <1..2>}. Which files changed is decided by the host with git, not by this report.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";

const prompt = process.argv[2] ?? "";
const base = (process.env.LLM_BASE_URL ?? "").replace(/\/+$/, "");
const model = process.env.SANDBOX_MODEL ?? "sandbox-coder";
const checks = (process.env.LL_CHECKS ?? "syntax").split(",").map((s) => s.trim()).filter(Boolean);

async function askForEdits() {
  const r = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: "system", content: 'You edit a repository. Reply ONLY with JSON {"files":[{"path":"relative/path","content":"full new content"}]}.' },
        { role: "user", content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(Number(process.env.SANDBOX_LLM_TIMEOUT_MS ?? 120_000)),
  });
  if (!r.ok) throw new Error(`LLM ${r.status}`);
  const body = await r.json();
  const text = String(body?.choices?.[0]?.message?.content ?? "").replace(/^```(?:json)?\s*|\s*```$/g, "");
  const files = JSON.parse(text).files;
  if (!Array.isArray(files)) throw new Error("LLM reply has no files[]");
  return files;
}

const root = "/workspace";
const changed = [];
for (const f of await askForEdits()) {
  const rel = normalize(String(f.path));
  if (rel.startsWith("..") || rel.startsWith(sep)) throw new Error(`refusing path outside workspace: ${f.path}`);
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, String(f.content));
  changed.push(rel);
}

const results = [];
for (const c of checks) {
  if (c === "syntax") {
    for (const f of changed.filter((x) => /\.(m?js|cjs)$/.test(x))) execFileSync(process.execPath, ["--check", join(root, f)], { stdio: "inherit" });
    results.push("syntax ✔");
  } else results.push(`${c} (not available in reference image)`);
}
console.log(`edited ${changed.length} file(s)`);
console.log(JSON.stringify({ checksSummary: results.join(", "), rounds: 1 }));
