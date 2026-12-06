import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, GATEWAY_URL } from "./api";
import type { Approval, TaskRef } from "./types";
import { usePoll } from "./hooks/usePoll";
import { useAction } from "./hooks/useAction";
import { useUrlState } from "./hooks/useUrlState";
import { fmtDateTime, fmtOffset } from "./lib/format";
import { TaskList } from "./components/TaskList";
import { TaskHeader } from "./components/TaskHeader";
import { Timeline } from "./components/Timeline";
import { Tabs } from "./components/Tabs";
import { ApprovalsTab } from "./components/ApprovalsTab";
import { MemoryTab } from "./components/MemoryTab";
import { TimeTab } from "./components/TimeTab";
import { AuditTab } from "./components/AuditTab";
import { Toasts } from "./components/Toasts";
import { Badge, Empty, Spinner } from "./components/ui";

const sameTask = (a: TaskRef | null, b: TaskRef | null) => !!a && !!b && a.domain === b.domain && a.taskId === b.taskId;

/** Interpolates the (polled) virtual clock between polls so countdowns tick every second. */
function useLiveClock(clock: { now: number; offsetMs: number } | undefined) {
  const base = useRef<{ now: number; at: number } | null>(null);
  const [, force] = useState(0);
  useEffect(() => {
    if (clock) base.current = { now: clock.now, at: Date.now() };
  }, [clock?.now]);
  useEffect(() => {
    const id = setInterval(() => force((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);
  const b = base.current;
  return { now: b ? b.now + (Date.now() - b.at) : Date.now(), offsetMs: clock?.offsetMs ?? 0 };
}

function IntroEmpty() {
  const demos = [
    { tag: "技术域", name: "SRE-Guard", flow: ["Sentry 告警", "查日志 / 搜代码（只读）", "提交修复 PR（需审批）", "拒绝 → 改记忆 → Resume", "按团队规范重提 → 执行"] },
    { tag: "财务域", name: "AP-Reconciler", flow: ["钉钉群转发差额", "查采购单 / 供应商", "询问供应商（需审批）", "休眠 72 小时 → 定时器唤醒催办", "供应商回复 → 人工裁定 → 待入账"] },
  ];
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
      <div className="text-center">
        <div className="text-base font-semibold">还没有任务，先触发一个演示</div>
        <div className="mt-1 text-xs text-zinc-500">Agent 的每一步——事件、思考、工具调用、审批、休眠与唤醒——都会在这里按时间线展开。</div>
      </div>
      <div className="grid w-full max-w-xl grid-cols-2 gap-3">
        {demos.map((d) => (
          <div key={d.name} className="rounded-lg bg-zinc-50 p-3 ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
            <div className="mb-1.5 flex items-center gap-1.5">
              <Badge tone={d.tag === "技术域" ? "sky" : "orange"}>{d.tag}</Badge>
              <span className="text-xs font-semibold">{d.name}</span>
            </div>
            <ol className="space-y-0.5 text-[11px] text-zinc-600 dark:text-zinc-400">
              {d.flow.map((f, i) => (
                <li key={f} className="flex gap-1.5">
                  <span className="text-zinc-400 tabular-nums">{i + 1}.</span>
                  {f}
                </li>
              ))}
            </ol>
          </div>
        ))}
      </div>
    </div>
  );
}

export function App({ operator, onSignOut }: { operator?: string; onSignOut?: () => void } = {}) {
  const { task: selected, tab, setTask, setTab } = useUrlState();

  const overview = usePoll("overview", api.overview);
  const approvals = usePoll("approvals", () => api.approvals("ALL"));
  const selKey = selected ? `${selected.domain}/${selected.taskId}` : null;
  const snapshot = usePoll(selKey, () => api.snapshot(selected!));
  const messages = usePoll("im", api.imMessages, tab === "approvals");
  const timers = usePoll(selected ? `timers/${selected.taskId}` : null, () => api.timers(selected!.taskId), tab === "time");
  const world = usePoll(selected ? `world/${selected.domain}` : null, () => api.world(selected!.domain), tab === "audit");

  const refreshAll = useCallback(() => {
    overview.refresh();
    approvals.refresh();
    snapshot.refresh();
    messages.refresh();
    timers.refresh();
    world.refresh();
  }, [overview.refresh, approvals.refresh, snapshot.refresh, messages.refresh, timers.refresh, world.refresh]);
  const { run, isBusy } = useAction(refreshAll);

  const tasks = overview.data?.tasks;
  const clock = useLiveClock(overview.data?.clock);
  const summary = tasks?.find((t) => sameTask(t, selected));

  // Auto-select: newest task when nothing is selected, or a task that appeared right after a demo trigger.
  const known = useRef<Set<string> | null>(null);
  const wantNewest = useRef(false);
  useEffect(() => {
    if (!tasks) return;
    const ids = new Set(tasks.map((t) => `${t.domain}/${t.taskId}`));
    if (wantNewest.current && known.current) {
      const fresh = tasks.find((t) => !known.current!.has(`${t.domain}/${t.taskId}`));
      if (fresh) {
        wantNewest.current = false;
        setTask({ domain: fresh.domain, taskId: fresh.taskId });
      }
    }
    known.current = ids;
    if (!selected && tasks.length) setTask({ domain: tasks[0]!.domain, taskId: tasks[0]!.taskId });
  }, [tasks, selected, setTask]);

  const demo = (kind: "sentry" | "finance") =>
    run(`demo:${kind}`, async () => {
      const r = await (kind === "sentry" ? api.demoSentry() : api.demoFinance());
      if (r?.taskId) setTask({ domain: r.domain ?? (kind === "sentry" ? "tech" : "finance"), taskId: r.taskId });
      else wantNewest.current = true;
      return r;
    }, kind === "sentry" ? "已投递 Sentry 告警" : "已投递钉钉群消息");

  const decide = (a: Approval, action: "approve" | "reject", note?: string, resume?: boolean) =>
    void run(
      `decide:${a.outboxId}`,
      () => api.decide(a.outboxId, action === "approve" ? { action } : { action, note: note || undefined, ...(resume === false ? { resume: false } : {}) }),
      action === "approve" ? "已同意执行" : resume === false ? "已拒绝 · 任务保持休眠，等待 Resume" : "已拒绝，Agent 将按意见纠偏",
    );

  const pendingTotal = overview.data?.approvals.pending ?? (approvals.data ?? []).filter((a) => a.status === "PENDING").length;
  const snap = snapshot.data;
  const armed = (timers.data?.timers ?? snap?.timers ?? []).filter((t) => t.status === "ARMED").length;
  // one failed poll is usually a dropped keep-alive socket; only call the gateway offline after two in a row
  const online = !overview.error || (overview.failures < 2 && overview.data !== undefined);

  const tabItems = useMemo(
    () => [
      { id: "approvals" as const, label: "审批", badge: pendingTotal ? <Badge tone="amber">{pendingTotal}</Badge> : undefined },
      { id: "memory" as const, label: "记忆", badge: snap ? <Badge>{Object.keys(snap.memory).length}</Badge> : undefined },
      { id: "time" as const, label: "时间", badge: armed ? <Badge tone="violet">⏰ {armed}</Badge> : undefined },
      { id: "audit" as const, label: "审计日志", badge: snap && !snap.auditIntact ? <Badge tone="red">!</Badge> : undefined },
    ],
    [pendingTotal, snap, armed],
  );

  return (
    <div className="flex h-full flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b border-zinc-200 bg-white px-4 py-2 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex size-6 items-center justify-center rounded-md bg-zinc-900 text-xs font-bold text-white dark:bg-zinc-100 dark:text-zinc-900">◉</div>
        <h1 className="text-sm font-semibold">上帝视角 · 长程 Agent 演示控制台</h1>
        <div className="ml-auto flex items-center gap-3 text-[11px] text-zinc-500">
          <span className="flex items-center gap-1.5" title={GATEWAY_URL}>
            <span className={`size-2 rounded-full ${online ? "bg-emerald-500" : "bg-rose-500"}`} />
            {online ? "网关在线" : "网关离线"}
          </span>
          <span className="font-mono tabular-nums" title="虚拟时钟">
            🕒 {fmtDateTime(clock.now)}
            {clock.offsetMs ? <span className="ml-1 text-violet-600 dark:text-violet-400">({fmtOffset(clock.offsetMs)})</span> : null}
          </span>
          {pendingTotal > 0 && <Badge tone="amber">待审批 {pendingTotal}</Badge>}
          {operator && (
            <span className="flex items-center gap-1.5" title="当前控制台操作员（记入审计）">
              👤 {operator}
              {onSignOut && (
                <button type="button" onClick={onSignOut} className="text-zinc-400 underline-offset-2 hover:text-zinc-700 hover:underline dark:hover:text-zinc-200">
                  退出
                </button>
              )}
            </span>
          )}
        </div>
      </header>

      {!online && (
        <div className="shrink-0 bg-rose-600 px-4 py-1 text-xs text-white">
          {overview.error?.message ?? `无法连接网关 ${GATEWAY_URL}`}。请确认网关已启动（开发可用 <code className="font-mono">pnpm --filter @ll/console fake-gateway</code>），正在自动重试…
        </div>
      )}

      <main className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3 p-3">
        {/* LEFT: tasks + state-machine timeline */}
        <section className="flex min-h-0 flex-col overflow-hidden rounded-lg bg-white ring-1 ring-zinc-200 dark:bg-zinc-900/40 dark:ring-zinc-800">
          <TaskList
            tasks={tasks}
            selected={selected}
            onSelect={setTask}
            onDemo={demo}
            busy={isBusy}
            now={clock.now}
            loadError={overview.error}
          />
          <div className="flex min-h-0 flex-1 flex-col border-t border-zinc-200 dark:border-zinc-800">
            {!selected ? (
              <IntroEmpty />
            ) : snapshot.error && !snap ? (
              <Empty icon="⚠" title="无法加载任务快照" hint={snapshot.error.message} className="flex-1" />
            ) : !snap ? (
              <div className="flex flex-1 items-center justify-center gap-2 text-xs text-zinc-500">
                <Spinner /> 加载任务快照…
              </div>
            ) : (
              <>
                <TaskHeader snap={snap} summary={summary} clockNow={clock.now} />
                <Timeline snap={snap} />
              </>
            )}
          </div>
        </section>

        {/* RIGHT: operator tabs */}
        <section className="flex min-h-0 flex-col overflow-hidden rounded-lg bg-zinc-50 ring-1 ring-zinc-200 dark:bg-zinc-900/40 dark:ring-zinc-800">
          <Tabs tab={tab} onTab={setTab} items={tabItems} />
          {tab === "approvals" && (
            <ApprovalsTab
              approvals={approvals.data}
              messages={messages.data}
              snap={snap}
              selected={selected}
              tasks={tasks ?? []}
              busy={isBusy}
              onDecide={decide}
            />
          )}
          {tab === "memory" &&
            (snap ? (
              <MemoryTab
                snap={snap}
                busy={isBusy}
                onSave={async (ns, key, value) => {
                  const r = await run(`mem:${selected!.taskId}:${ns}/${key}`, () => api.setMemory(selected!, key, value, ns), `已写入 ${key}`);
                  return r !== undefined;
                }}
                onResume={(note) => void run(`resume:${selected!.taskId}`, () => api.resume(selected!, note || undefined), "已发送 Resume")}
              />
            ) : (
              <Empty icon="✱" title="先在左侧选择一个任务" hint="记忆是按任务存储的：业务状态 + 可编辑的规则。" />
            ))}
          {tab === "time" && (
            <TimeTab
              snap={snap}
              timers={timers.data?.timers}
              clockNow={clock.now}
              offsetMs={clock.offsetMs}
              busy={isBusy}
              onAdvance={(hours) => void run("clock:advance", () => api.advanceClock(hours), `时钟已快进 ${hours} 小时`)}
              onReset={() => void run("clock:reset", () => api.resetClock(), "时钟已重置")}
              onVendorReply={async (text, key) => (await run(key, () => api.vendorReply(selected!, text), "已投递供应商回复")) !== undefined}
            />
          )}
          {tab === "audit" && <AuditTab snap={snap} world={world.data} />}
        </section>
      </main>
      <Toasts />
    </div>
  );
}
