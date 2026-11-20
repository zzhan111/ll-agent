import type { TaskRef, TaskSummary } from "../types";
import { fmtAgo, templateLabel, waitOnText } from "../lib/format";
import { Badge, Button, DomainTag, StatusChip } from "./ui";

interface Props {
  tasks: TaskSummary[] | undefined;
  selected: TaskRef | null;
  onSelect: (t: TaskRef) => void;
  onDemo: (kind: "sentry" | "finance") => void;
  busy: (key: string) => boolean;
  now: number;
  loadError: Error | null;
}

export function TaskList({ tasks, selected, onSelect, onDemo, busy, now, loadError }: Props) {
  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 px-3 py-2 dark:border-zinc-800">
        <Button variant="primary" busy={busy("demo:sentry")} onClick={() => onDemo("sentry")}>
          <span aria-hidden>⚡</span> 触发 Sentry 告警（SRE-Guard）
        </Button>
        <Button variant="primary" busy={busy("demo:finance")} onClick={() => onDemo("finance")}>
          <span aria-hidden>💬</span> 模拟钉钉群转发（AP-Reconciler）
        </Button>
      </div>
      <div className="scroll-thin max-h-56 min-h-14 overflow-y-auto">
        {tasks === undefined ? (
          <div className="px-3 py-4 text-xs text-zinc-500">{loadError ? "网关不可达，正在重试…" : "加载任务…"}</div>
        ) : tasks.length === 0 ? (
          <div className="px-3 py-3 text-xs text-zinc-400">任务列表为空 · 两个域的任务都会出现在这里</div>
        ) : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
            {tasks.map((t) => {
              const active = selected?.taskId === t.taskId && selected?.domain === t.domain;
              return (
                <li key={`${t.domain}/${t.taskId}`}>
                  <button
                    type="button"
                    onClick={() => onSelect({ domain: t.domain, taskId: t.taskId })}
                    className={`flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors ${
                      active
                        ? "bg-zinc-900/[.06] shadow-[inset_3px_0_0] shadow-zinc-900 dark:bg-white/[.07] dark:shadow-zinc-100"
                        : "hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                    }`}
                  >
                    <DomainTag domain={t.domain} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium">{t.title || templateLabel(t.template)}</span>
                      </div>
                      <div className="flex items-center gap-1.5 truncate text-[11px] text-zinc-500">
                        <code className="font-mono">{t.taskId}</code>
                        <span>·</span>
                        <span>{templateLabel(t.template)}</span>
                        {t.status === "SLEEPING" && t.waitOn && (
                          <>
                            <span>·</span>
                            <span className="truncate">{waitOnText(t.waitOn)}</span>
                          </>
                        )}
                      </div>
                    </div>
                    {t.pendingApprovals > 0 && (
                      <Badge tone="amber" className="pulse-ring" title="待审批数">
                        待审批 {t.pendingApprovals}
                      </Badge>
                    )}
                    <StatusChip status={t.status} />
                    <span className="w-14 shrink-0 text-right text-[11px] text-zinc-400 tabular-nums">{fmtAgo(t.updatedAt, t.updatedAt > Date.now() + 5000 ? now : Date.now())}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
