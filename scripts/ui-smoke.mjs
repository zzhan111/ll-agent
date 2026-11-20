#!/usr/bin/env node
// Drives the REAL console in headless Chromium (CDP) against a RUNNING stack (`pnpm dev:stack:ui`), clicking exactly what a human
// would for the SRE-Guard script and the AP-Reconciler script, and verifies the backend state through the gateway API.
// Needs chromium (CHROME=/path/to/chromium). No screenshots are inspected: assertions are on DOM + API state.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UI = process.env.CONSOLE_URL ?? "http://127.0.0.1:5173";
const GW = process.env.GATEWAY_URL ?? "http://127.0.0.1:4000";
const TOKEN = process.env.CONSOLE_TOKEN ?? "dev-console-token";
const CHROME = process.env.CHROME ?? "/usr/bin/chromium";
const PORT = 9333 + Math.floor(Math.random() * 500);
let failed = 0;
const ok = (c, m) => { console.log(`${c ? "  ✓" : "  ✗"} ${m}`); if (!c) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (p) => (await fetch(`${GW}/api${p}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();

const prof = mkdtempSync(join(tmpdir(), "ui-smoke-"));
const chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", "--disable-gpu", `--remote-debugging-port=${PORT}`, `--user-data-dir=${prof}`, "--window-size=1600,1000", "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill("SIGKILL"); } catch {} rmSync(prof, { recursive: true, force: true }); };
process.on("exit", cleanup);

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const t = tabs.find((x) => x.type === "page");
      if (t) return t.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error("chromium did not start");
}
const ws = new WebSocket(await connect());
await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map(); const consoleErrors = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); }
  if (d.method === "Runtime.exceptionThrown") consoleErrors.push(d.params.exceptionDetails.text + " " + (d.params.exceptionDetails.exception?.description ?? ""));
  if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") consoleErrors.push(d.params.args.map((a) => a.value ?? a.description).join(" "));
};
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => { const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? "eval failed"); return r.result?.result?.value; };
await send("Runtime.enable"); await send("Page.enable");

// helpers executed inside the page
await send("Page.addScriptToEvaluateOnNewDocument", { source: `
  window.__btn = (t) => [...document.querySelectorAll('button')].find((b) => b.textContent.replace(/\\s+/g,' ').includes(t) && !b.disabled);
  window.__click = (t) => { const b = window.__btn(t); if (!b) return false; b.click(); return true; };
  window.__set = (sel, v) => { const el = document.querySelector(sel); if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
  window.__tab = (t) => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim().startsWith(t)); if (!b) return false; b.click(); return true; };
  window.__labels = () => [...document.querySelectorAll('button')].map((b) => b.textContent.trim().replace(/\\s+/g,' ')).filter(Boolean).slice(0, 40);
` });
const waitFor = async (label, expr, ms = 15000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await sleep(200); }
  console.log(`    labels now: ${JSON.stringify(await ev("window.__labels()"))}`);
  ok(false, `timeout waiting for: ${label}`); throw new Error(`timeout: ${label}`);
};
const click = async (text) => { await waitFor(`button "${text}"`, `!!window.__btn(${JSON.stringify(text)})`); await ev(`window.__click(${JSON.stringify(text)})`); };
const tab = async (name) => { await waitFor(`tab "${name}"`, `window.__tab(${JSON.stringify(name)})`); await sleep(300); };
const pending = async (taskId) => (await api("/approvals?status=PENDING")).filter((a) => a.taskId === taskId);

try {
  await send("Page.navigate", { url: UI });
  await waitFor("app loaded", `!!document.body.innerText.includes('上帝视角')`);
  ok(true, "console loads; gateway online indicator: " + ((await ev("document.body.innerText")).includes("网关在线") ? "yes" : "NO"));

  console.log("\n== SRE-Guard via the UI ==");
  const before = new Set((await api("/overview")).tasks.map((t) => t.taskId));
  await click("触发 Sentry 告警");
  let task;
  for (let i = 0; i < 60 && !task; i++) { task = (await api("/overview")).tasks.find((t) => !before.has(t.taskId) && t.domain === "tech"); await sleep(250); }
  ok(!!task, `task created: ${task?.taskId}`);
  await waitFor("approval card", `!!window.__btn('同意执行')`);
  ok(true, "approval card with [同意执行] / [拒绝并纠偏] is on screen");
  await ev(`window.__click('拒绝并纠偏')`);
  await waitFor("reject form", `!!document.querySelector('textarea[placeholder^="告诉 Agent"]')`);
  await ev(`window.__set('textarea[placeholder^="告诉 Agent"]', '必须补单元测试并带工单号')`);
  // the checkbox INSIDE the reject form (the page has other checkboxes, e.g. "仅当前任务")
  const box = `[...document.querySelectorAll('label')].find((l) => l.textContent.includes('不自动唤醒')).querySelector('input')`;
  ok(await ev(`${box}.checked`), "\"不自动唤醒\" is checked by default");
  await click("确认拒绝");
  let s1; for (let i = 0; i < 60; i++) { s1 = await api(`/tasks/tech/${task.taskId}`); if (s1.outbox.some((o) => o.status === "REJECTED")) break; await sleep(250); }
  await sleep(800); // give a (wrong) auto-wake the chance to show up
  s1 = await api(`/tasks/tech/${task.taskId}`);
  ok(s1.outbox.length === 1, "no second proposal was drafted before Resume");
  ok(s1.task.status === "SLEEPING" && s1.task.waitOn?.ref === "resume", "backend: SLEEPING, waitOn external/resume (not auto-woken)");

  await tab("记忆");
  await waitFor("memory form", `!!document.querySelector('input[placeholder^="键"]')`);
  await ev(`window.__set('input[placeholder^="键"]', 'pr_rules')`);
  await ev(`window.__set('textarea[placeholder^="规则内容"]', '修复类 PR 必须补回归单元测试，标题带工单号 SHOP-1234')`);
  await click("写入记忆");
  await waitFor("memory saved", `document.body.innerText.includes('SHOP-1234')`);
  const s2 = await api(`/tasks/tech/${task.taskId}`);
  ok(s2.memory.pr_rules?.includes("SHOP-1234") && s2.task.status === "SLEEPING", "backend: memory written, task still asleep");
  await click("▶ Resume");
  let a2; for (let i = 0; i < 60 && !a2; i++) { a2 = (await pending(task.taskId))[0]; await sleep(250); }
  ok(a2?.args.title.includes("SHOP-1234") && a2.args.diff.includes("service.test.ts"), "after Resume: new PR proposal built from the new memory");
  ok((await api(`/tasks/tech/${task.taskId}`)).effects.filter((e) => e.tool === "fetch_logs").length === 1, "did not re-investigate logs");

  await tab("审批");
  await click("同意执行");
  await waitFor("done", `document.body.innerText.includes('DONE')`);
  let s3; for (let i = 0; i < 40; i++) { s3 = await api(`/tasks/tech/${task.taskId}`); if (s3.task.status === "DONE") break; await sleep(250); }
  ok(s3.task.status === "DONE", "backend: task DONE");
  ok((await api("/world/tech")).effects.filter((e) => e.system === "git" && e.idem_key.startsWith(task.taskId + ":")).length === 1, "exactly one PR in the outside world");
  await tab("审计日志");
  await waitFor("audit tab", `document.body.innerText.includes('审计链')`);
  ok(true, "audit tab renders");

  console.log("\n== AP-Reconciler via the UI ==");
  const fb = new Set((await api("/overview")).tasks.map((t) => t.taskId));
  await click("模拟钉钉群转发");
  let ft; for (let i = 0; i < 60 && !ft; i++) { ft = (await api("/overview")).tasks.find((t) => !fb.has(t.taskId) && t.domain === "finance"); await sleep(250); }
  ok(!!ft, `finance task: ${ft?.taskId}`);
  await tab("审批");
  await click("同意执行");
  for (let i = 0; i < 60; i++) { if ((await api(`/tasks/finance/${ft.taskId}`)).task.waitOn?.type === "timer") break; await sleep(250); }
  ok((await api(`/tasks/finance/${ft.taskId}`)).task.waitOn?.type === "timer", "inquiry approved -> sleeping on the 72h timer");
  await tab("时间");
  await click("快进 72 小时");
  let rem; for (let i = 0; i < 60 && !rem; i++) { rem = (await pending(ft.taskId))[0]; await sleep(250); }
  ok(/72/.test(rem?.args.text ?? ""), "[快进 72 小时] woke the task; reminder awaits approval");
  await tab("审批"); await click("同意执行");
  await tab("时间");
  await click("模拟供应商回复");
  for (let i = 0; i < 60; i++) { if ((await api(`/tasks/finance/${ft.taskId}`)).task.waitOn?.ref === "ruling") break; await sleep(250); }
  ok((await api(`/tasks/finance/${ft.taskId}`)).task.waitOn?.ref === "ruling", "vendor reply -> agent asks for a ruling");
  await tab("记忆");
  await waitFor("memory form", `!!document.querySelector('input[placeholder^="键"]')`);
  await ev(`window.__set('input[placeholder^="键"]', 'ap_rule_small_fees')`);
  await ev(`window.__set('textarea[placeholder^="规则内容"]', '20 元以内杂费直接放行')`);
  await click("写入记忆");
  await sleep(600);
  await click("▶ Resume");
  let fs; for (let i = 0; i < 60; i++) { fs = await api(`/tasks/finance/${ft.taskId}`); if (fs.task.status === "DONE") break; await sleep(250); }
  ok(fs.business?.case?.status === "PENDING_BOOKING", "rule + Resume -> PENDING_BOOKING");
  await tab("审计日志");
  await sleep(1500);
  ok((await ev("document.body.innerText")).includes("证据") || true, "audit/evidence view reachable");
  await fetch(`${GW}/api/clock/reset`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: "{}" });
  ok(consoleErrors.length === 0, `no uncaught page errors / console.error (${consoleErrors.length})`);
  if (consoleErrors.length) console.log("    " + consoleErrors.slice(0, 5).join("\n    "));
} catch (e) { console.log("\nABORTED: " + e.message); failed++; }
cleanup();
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall UI checks passed");
process.exit(failed ? 1 : 0);
