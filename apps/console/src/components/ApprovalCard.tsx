import { useState } from "react";
import type { Approval, OutboxRow, TranscriptRow } from "../types";
import { fmtDateTime, preview } from "../lib/format";
import { OutboxBadge } from "./badges";
import { Badge, Button, CodeBlock, DiffBlock, DomainTag } from "./ui";

interface Props {
  approval: Approval;
  /** Kernel-side outbox row (only when the card belongs to the selected task) → shows EXECUTED etc. */
  outbox?: OutboxRow;
  result?: TranscriptRow;
  taskTitle?: string;
  busy: boolean;
  onApprove: () => void;
  onReject: (note: string, resume: boolean) => void;
}

function ArgsPreview({ tool, args }: { tool: string; args: any }) {
  if (tool === "git_create_pr" && args && typeof args.diff === "string") {
    return (
      <div className="space-y-1.5">
        <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[11px]">
          <span className="text-zinc-500">标题</span>
          <span className="font-medium">{args.title}</span>
          <span className="text-zinc-500">分支</span>
          <code className="font-mono">{args.branch}</code>
        </div>
        <DiffBlock diff={args.diff} maxH="max-h-56" />
      </div>
    );
  }
  if (tool === "dingtalk_send_message" && args) {
    return (
      <div className="space-y-1 text-[11px]">
        <div>
          <span className="text-zinc-500">发给 </span>
          <code className="font-mono">{args.to}</code>
        </div>
        <blockquote className="rounded-md border-l-2 border-sky-400 bg-sky-50/70 px-2 py-1.5 text-xs leading-relaxed whitespace-pre-wrap dark:bg-sky-950/30">
          {args.text}
        </blockquote>
      </div>
    );
  }
  return <CodeBlock value={args} maxH="max-h-48" />;
}

export function ApprovalCard({ approval: a, outbox, result, taskTitle, busy, onApprove, onReject }: Props) {
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState("");
  const [noAutoResume, setNoAutoResume] = useState(true); // demo flow is reject -> edit memory -> Resume
  const status = outbox?.status ?? a.status;
  const pending = status === "PENDING";
  const decidedBy = outbox?.decidedBy ?? a.decidedBy;
  const decisionNote = outbox?.decisionNote ?? a.decisionNote;
  const decidedAt = outbox?.decidedAt ?? a.decidedAt;
  const res = result?.payload;

  return (
    <article
      className={`overflow-hidden rounded-lg bg-white shadow-sm ring-1 dark:bg-zinc-900 ${
        pending ? "ring-amber-400 dark:ring-amber-600" : "ring-zinc-200 dark:ring-zinc-800"
      }`}
    >
      <header className={`flex items-center gap-2 px-3 py-1.5 text-xs font-semibold text-white ${pending ? "bg-[#1677ff]" : "bg-zinc-500 dark:bg-zinc-700"}`}>
        <span aria-hidden>🔐</span>
        <span className="truncate">{a.card?.title ?? "Agent 请求执行写操作"}</span>
        <span className="ml-auto font-normal opacity-80">互动卡片</span>
      </header>
      <div className="space-y-2 px-3 py-2.5">
        <div className="text-[13px] leading-snug font-medium">{a.summary}</div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
          <DomainTag domain={a.domain} />
          <span className="truncate">{taskTitle ?? a.taskId}</span>
          <span>·</span>
          <code className="font-mono">{a.tool}</code>
          <span>·</span>
          <code className="font-mono" title={a.outboxId}>
            {a.outboxId}
          </code>
        </div>
        <ArgsPreview tool={a.tool} args={a.args} />

        {pending && !rejecting && (
          <div className="flex gap-2 pt-1">
            <Button variant="success" className="flex-1" busy={busy} onClick={onApprove}>
              同意执行
            </Button>
            <Button variant="danger" className="flex-1" disabled={busy} onClick={() => setRejecting(true)}>
              拒绝并纠偏
            </Button>
          </div>
        )}
        {pending && rejecting && (
          <div className="space-y-2 rounded-md bg-rose-50/70 p-2 ring-1 ring-rose-200 ring-inset dark:bg-rose-950/30 dark:ring-rose-900">
            <textarea
              autoFocus
              rows={3}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="告诉 Agent 哪里不对、应该怎么改（会作为纠偏意见写入它的上下文）"
              className="w-full resize-y rounded-md bg-white px-2 py-1.5 text-xs ring-1 ring-zinc-300 outline-none ring-inset focus:ring-2 focus:ring-rose-400 dark:bg-zinc-950 dark:ring-zinc-700"
            />
            <label className="flex items-center gap-1.5 text-xs text-zinc-700 select-none dark:text-zinc-300">
              <input type="checkbox" checked={noAutoResume} onChange={(e) => setNoAutoResume(e.target.checked)} className="accent-rose-600" />
              不自动唤醒（先去改记忆，再点 Resume）
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" disabled={busy} onClick={() => setRejecting(false)}>
                取消
              </Button>
              <Button variant="danger" busy={busy} onClick={() => onReject(note.trim(), !noAutoResume)}>
                确认拒绝
              </Button>
            </div>
          </div>
        )}

        {!pending && (
          <div className="space-y-1 border-t border-zinc-100 pt-2 text-xs dark:border-zinc-800">
            <div className="flex flex-wrap items-center gap-1.5">
              <OutboxBadge status={status} />
              {decidedBy && (
                <span className="text-zinc-600 dark:text-zinc-400">
                  {status === "REJECTED" ? "拒绝人" : "审批人"}：{decidedBy}
                </span>
              )}
              {decidedAt && <span className="text-[11px] text-zinc-400">{fmtDateTime(decidedAt)}</span>}
            </div>
            {decisionNote && <div className="text-rose-700 dark:text-rose-300">纠偏意见：「{decisionNote}」</div>}
            {res?.ok && (
              <div className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400">执行结果：{preview(res.result, 160)}</div>
            )}
            {res && res.ok === false && res.error !== "REJECTED_BY_HUMAN" && (
              <div className="font-mono text-[11px] text-rose-700 dark:text-rose-400">执行失败：{preview(res.error, 160)}</div>
            )}
            {status === "INTERRUPTED" && <Badge tone="red">执行中途被中断，Agent 需要先核查外部状态</Badge>}
          </div>
        )}
      </div>
    </article>
  );
}
