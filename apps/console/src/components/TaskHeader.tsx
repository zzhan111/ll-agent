import type { Snapshot, TaskSummary } from "../types";
import { fmtDateTime, fmtDuration, templateLabel, waitOnText, wantsHumanResume } from "../lib/format";
import { Badge, DomainTag, StatusChip } from "./ui";

export function TaskHeader({ snap, summary, clockNow }: { snap: Snapshot; summary?: TaskSummary; clockNow: number }) {
  const t = snap.task;
  const timer = t.waitOn?.type === "timer" ? snap.timers.find((x) => x.timer_id === t.waitOn?.ref) ?? snap.timers.find((x) => x.status === "ARMED") : undefined;
  return (
    <div className="space-y-1.5 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
      <div className="flex items-center gap-2">
        <DomainTag domain={snap.meta.domain} />
        <h2 className="min-w-0 truncate text-sm font-semibold">{summary?.title || templateLabel(snap.meta.template)}</h2>
        <div className="ml-auto flex items-center gap-1.5">
          <StatusChip status={t.status} size="md" />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
        <code className="font-mono text-zinc-600 dark:text-zinc-400">{snap.meta.taskId}</code>
        <span>{templateLabel(snap.meta.template)}</span>
        <span title="每次被唤醒执行都会递增（防止旧执行者写入）">
          epoch <b className="font-semibold text-zinc-700 tabular-nums dark:text-zinc-300">{t.epoch}</b>
        </span>
        <span title="崩溃恢复次数（重放或中断）">
          重启 <b className={`font-semibold tabular-nums ${t.restartCount ? "text-orange-600 dark:text-orange-400" : "text-zinc-700 dark:text-zinc-300"}`}>{t.restartCount}</b>
        </span>
        <span>更新于 {fmtDateTime(t.updatedAt)}</span>
        <span className="ml-auto">
          {snap.auditIntact ? (
            <Badge tone="green" title="audit_log 哈希链逐条校验通过">
              🔗 审计链完整 · {snap.audit.length} 条
            </Badge>
          ) : (
            <Badge tone="red" title="audit_log 哈希链校验失败：记录可能被篡改">
              ⚠ 审计链断裂
            </Badge>
          )}
        </span>
      </div>
      {t.status === "SLEEPING" && (
        <div className="flex items-center gap-2 rounded-md bg-violet-50 px-2.5 py-1.5 text-xs text-violet-800 ring-1 ring-violet-200 ring-inset dark:bg-violet-950/40 dark:text-violet-200 dark:ring-violet-900">
          <span aria-hidden>☾</span>
          <span className="font-medium">休眠中 · {waitOnText(t.waitOn) || "等待外部事件"}</span>
          {timer && (
            <span className="ml-auto tabular-nums">
              {timer.fire_at > clockNow ? `${fmtDuration(timer.fire_at - clockNow)}后触发` : "已到期，等待投递"}
            </span>
          )}
          {wantsHumanResume(t.waitOn) && <span className="ml-auto">改完记忆后到「记忆」页点 Resume</span>}
          {t.waitOn?.type === "outbox" && <span className="ml-auto">到「审批」页处理卡片</span>}
        </div>
      )}
      {t.status === "FAILED" && t.lastError && (
        <div className="rounded-md bg-rose-50 px-2.5 py-1.5 font-mono text-[11px] text-rose-800 ring-1 ring-rose-200 ring-inset dark:bg-rose-950/40 dark:text-rose-200 dark:ring-rose-900">
          {t.lastError}
        </div>
      )}
    </div>
  );
}
