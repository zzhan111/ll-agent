#!/usr/bin/env node
// End-to-end acceptance run against a RUNNING stack (`pnpm dev:stack` or docker compose up), over real HTTP.
// Plays both demo scripts exactly as a human would in the console, asserting the state machine at every step.
const GW = process.env.GATEWAY_URL ?? "http://127.0.0.1:4000";
const TOKEN = process.env.CONSOLE_TOKEN ?? "dev-console-token";
let failed = 0;
const ok = (c, m) => { console.log(`${c ? "  ✓" : "  ✗"} ${m}`); if (!c) failed++; };
const api = async (path, body, method) => {
  const r = await fetch(`${GW}/api${path}`, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) console.log(`    (HTTP ${r.status} ${path}: ${JSON.stringify(j).slice(0, 200)})`);
  const out = Array.isArray(j) ? j : { ...j };
  out.status = r.status;
  return out;
};
const until = async (label, fn, ms = 15000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 150)); }
  ok(false, `timeout: ${label}`); throw new Error(`timeout: ${label}`);
};
const pending = async (taskId) => (await api("/approvals?status=PENDING")).filter((a) => a.taskId === taskId);
const waitPending = (taskId, afterId) => until(`pending approval for ${taskId}`, async () => (await pending(taskId)).find((a) => a.outboxId !== afterId));
const snap = async (domain, id) => api(`/tasks/${domain}/${id}`);
const waitStatus = (domain, id, st) => until(`${id} -> ${st}`, async () => ((await snap(domain, id)).task?.status === st ? await snap(domain, id) : null));
const newestTask = async (domain, before) => until(`new ${domain} task`, async () => (await api("/overview")).tasks?.find((t) => t.domain === domain && !before.has(t.taskId)));
const ids = async (domain) => new Set((await api("/overview")).tasks?.filter((t) => t.domain === domain).map((t) => t.taskId));

try {
  console.log("\n== SRE-Guard (tech domain) ==");
  const before = await ids("tech");
  const d = await api("/demo/sentry", {});
  ok(d.status < 300, "Sentry webhook accepted");
  const task = await newestTask("tech", before);
  const id = task.taskId;
  const a1 = await waitPending(id);
  ok(a1.tool === "git_create_pr", `git_create_pr intercepted by Outbox (${a1.outboxId})`);
  let s = await snap("tech", id);
  ok(s.task.status === "SLEEPING" && s.task.waitOn?.type === "outbox", "task is SLEEPING on the approval");
  let w = await api("/world/tech");
  ok((w.effects ?? []).filter((e) => e.idem_key.startsWith(id + ":")).length === 0, "nothing executed in the outside world yet (for this task)");

  const rej = await api(`/approvals/${a1.outboxId}/decision`, { action: "reject", note: "必须补单元测试并带工单号", resume: false, actor: "smoke" });
  ok(rej.ok !== false, "rejected with correction, resume=false");
  s = await waitStatus("tech", id, "SLEEPING");
  ok(s.task.waitOn?.ref === "resume", "stays asleep until Resume");
  await api(`/tasks/tech/${id}/memory`, { key: "pr_rules", value: "修复类 PR 必须补回归单元测试，标题带工单号 SHOP-1234", actor: "smoke" });
  await api(`/tasks/tech/${id}/resume`, { actor: "smoke" });
  const a2 = await waitPending(id, a1.outboxId);
  ok(a2.args.title.includes("SHOP-1234") && a2.args.diff.includes("service.test.ts"), "new PR proposal built from memory (title + test)");
  s = await snap("tech", id);
  ok(s.effects.filter((e) => e.tool === "fetch_logs").length === 1, "did NOT re-investigate the logs");
  const ap = await api(`/approvals/${a2.outboxId}/decision`, { action: "approve", actor: "smoke" });
  ok(ap.ok !== false, "approved");
  s = await waitStatus("tech", id, "DONE");
  w = await api("/world/tech");
  ok((w.effects ?? []).filter((e) => e.system === "git" && e.idem_key.startsWith(id + ":")).length === 1, "exactly one PR created through the Tool Proxy");
  ok(s.auditIntact === true, "audit hash chain intact");

  console.log("\n== AP-Reconciler (finance domain) ==");
  const fb = await ids("finance");
  await api("/demo/finance", {});
  const ft = await newestTask("finance", fb);
  const fid = ft.taskId;
  const f1 = await waitPending(fid);
  ok(f1.tool === "dingtalk_send_message" && /320/.test(f1.args.text), "vendor inquiry intercepted (mentions 320)");
  await api(`/approvals/${f1.outboxId}/decision`, { action: "approve", actor: "smoke" });
  s = await until("finance sleeping on timer", async () => { const x = await snap("finance", fid); return x.task?.waitOn?.type === "timer" ? x : null; });
  ok(true, "inquiry sent, task SLEEPING on the 72h timer");
  const tm = await api(`/timers?taskId=${fid}`);
  ok(tm.timers?.length === 1 && tm.timers[0].status === "ARMED", "72h timer ARMED in timer-service");

  const adv = await api("/clock/advance", { hours: 72 });
  ok(adv.ok !== false, "fast-forwarded 72h");
  const f2 = await waitPending(fid, f1.outboxId);
  ok(/72/.test(f2.args.text), "timer woke the task: reminder drafted and intercepted");
  await api(`/approvals/${f2.outboxId}/decision`, { action: "approve", actor: "smoke" });
  await until("reminder sent", async () => (await api("/world/finance")).effects?.filter((e) => e.system === "dingtalk" && e.idem_key.startsWith(fid + ":")).length === 2);

  await api(`/tasks/finance/${fid}/vendor-reply`, { text: "差额 320 元：305 元运费（采购单约定运费实报实销）+ 15 元包装费", from: "老周" });
  s = await until("asks for ruling", async () => { const x = await snap("finance", fid); return x.task?.waitOn?.ref === "ruling" ? x : null; });
  ok(!s.business?.case, "no rule yet -> agent asks for a human ruling instead of pushing through");
  await api(`/tasks/finance/${fid}/memory`, { key: "ap_rule_small_fees", value: "20 元以内杂费直接放行", actor: "smoke" });
  await api(`/tasks/finance/${fid}/resume`, { actor: "smoke" });
  s = await waitStatus("finance", fid, "DONE");
  ok(s.business?.case?.status === "PENDING_BOOKING", "advanced to PENDING_BOOKING");
  ok((s.business?.case?.evidence ?? []).length >= 5, `evidence chain has ${(s.business?.case?.evidence ?? []).length} items`);
  ok(s.auditIntact === true, "audit hash chain intact");
  await api("/clock/reset", {});
} catch (e) {
  console.log(`\nABORTED: ${e.message}`); failed++;
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
