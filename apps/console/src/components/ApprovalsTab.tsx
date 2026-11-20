import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Approval, ImMessage, Snapshot, TaskRef, TaskSummary } from "../types";
import { fmtTime } from "../lib/format";
import { ApprovalCard } from "./ApprovalCard";
import { Badge, Empty } from "./ui";

interface Props {
  approvals: Approval[] | undefined;
  messages: ImMessage[] | undefined;
  snap: Snapshot | undefined;
  selected: TaskRef | null;
  tasks: TaskSummary[];
  busy: (key: string) => boolean;
  onDecide: (a: Approval, action: "approve" | "reject", note?: string, resume?: boolean) => void;
}

type ChatItem =
  | { kind: "card"; at: number; key: string; approval: Approval }
  | { kind: "bot"; at: number; key: string; msg: ImMessage }
  | { kind: "human"; at: number; key: string; sender: string; text: string; tag: string };

function Bubble({ side, name, at, children, avatar }: { side: "left" | "right"; name: string; at: number; avatar: string; children: ReactNode }) {
  return (
    <div className={`flex gap-2 ${side === "right" ? "flex-row-reverse" : ""}`}>
      <div
        className={`flex size-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white ${
          side === "right" ? "bg-[#1677ff]" : "bg-zinc-400 dark:bg-zinc-600"
        }`}
      >
        {avatar}
      </div>
      <div className={`flex max-w-[88%] min-w-0 flex-col gap-0.5 ${side === "right" ? "items-end" : "items-start"}`}>
        <div className="text-[10.5px] text-zinc-400">
          {name} · {fmtTime(at)}
        </div>
        {children}
      </div>
    </div>
  );
}

export function ApprovalsTab({ approvals, messages, snap, selected, tasks, busy, onDecide }: Props) {
  const [onlyCurrent, setOnlyCurrent] = useState(true);
  const filterOn = onlyCurrent && !!selected;
  const titles = useMemo(() => new Map(tasks.map((t) => [`${t.domain}/${t.taskId}`, t.title ?? t.taskId])), [tasks]);

  const items = useMemo(() => {
    const out: ChatItem[] = [];
    const mine = (domain?: string, taskId?: string) =>
      !filterOn || ((!taskId || taskId === selected!.taskId) && (!domain || domain === selected!.domain));
    const cardIds = new Set<string>();
    for (const a of approvals ?? []) {
      if (!mine(a.domain, a.taskId)) continue;
      cardIds.add(a.outboxId);
      out.push({ kind: "card", at: a.createdAt, key: `card-${a.outboxId}`, approval: a });
    }
    for (const m of messages ?? []) {
      if (m.outboxId && cardIds.has(m.outboxId)) continue; // rendered as the interactive card
      if (m.kind === "card") continue; // cards are drawn from /api/approvals; never as plain bot bubbles
      if (!mine(m.domain, m.taskId)) continue;
      out.push({ kind: "bot", at: m.createdAt ?? 0, key: `im-${m.id}`, msg: m });
    }
    // inbound human messages of the selected task (what the group/vendor said) for context
    if (snap && (filterOn || !selected)) {
      for (const r of snap.transcript) {
        if (r.kind !== "user") continue;
        const p = r.payload ?? {};
        if (p.type === "im.message")
          out.push({ kind: "human", at: r.createdAt, key: `in-${r.seq}`, sender: p.payload?.sender ?? "群成员", text: p.payload?.text ?? "", tag: "群消息" });
        if (p.type === "vendor.reply")
          out.push({ kind: "human", at: r.createdAt, key: `in-${r.seq}`, sender: p.payload?.from ?? "供应商", text: p.payload?.text ?? "", tag: "供应商" });
      }
    }
    return out.sort((a, b) => a.at - b.at);
  }, [approvals, messages, snap, filterOn, selected]);

  const pending = (approvals ?? []).filter((a) => a.status === "PENDING");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length, selected?.taskId]);

  const outboxOf = (a: Approval) =>
    snap && snap.meta.taskId === a.taskId ? snap.outbox.find((o) => o.id === a.outboxId) : undefined;
  const resultOf = (a: Approval) => {
    const ob = outboxOf(a);
    return ob ? snap!.transcript.find((r) => r.kind === "tool_result" && r.callId === ob.callId) : undefined;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-zinc-200 bg-white px-3 py-1.5 text-xs dark:border-zinc-800 dark:bg-zinc-900/60">
        <span className="font-semibold">钉钉 · {selected?.domain === "finance" ? "财务 AP 群" : selected?.domain === "tech" ? "SRE 值班群" : "全部群"}</span>
        {pending.length > 0 ? <Badge tone="amber">全局待审批 {pending.length}</Badge> : <Badge>无待审批</Badge>}
        <label className="ml-auto flex items-center gap-1.5 text-zinc-600 select-none dark:text-zinc-400">
          <input type="checkbox" checked={onlyCurrent} disabled={!selected} onChange={(e) => setOnlyCurrent(e.target.checked)} />
          仅当前任务
        </label>
      </div>
      <div ref={ref} className="scroll-thin min-h-0 flex-1 space-y-3 overflow-y-auto bg-[#f2f3f5] px-3 py-3 dark:bg-zinc-950">
        {approvals === undefined ? (
          <div className="text-xs text-zinc-500">加载中…</div>
        ) : items.length === 0 ? (
          <Empty icon="💬" title="群里还没有消息" hint="Agent 发起写操作时，审批卡片会推送到这里；同意后才会真正执行。" />
        ) : (
          items.map((it) => {
            if (it.kind === "card") {
              const a = it.approval;
              const k = `decide:${a.outboxId}`;
              return (
                <Bubble key={it.key} side="right" name={a.domain === "tech" ? "SRE-Guard 机器人" : "AP-Reconciler 机器人"} at={it.at} avatar="AI">
                  <div className="w-[min(560px,100%)]">
                    <ApprovalCard
                      approval={a}
                      outbox={outboxOf(a)}
                      result={resultOf(a)}
                      taskTitle={titles.get(`${a.domain}/${a.taskId}`)}
                      busy={busy(k)}
                      onApprove={() => onDecide(a, "approve")}
                      onReject={(note, resume) => onDecide(a, "reject", note, resume)}
                    />
                  </div>
                </Bubble>
              );
            }
            if (it.kind === "bot") {
              const m = it.msg;
              return (
                <Bubble key={it.key} side="right" name={`机器人 → ${m.to ?? m.conversationId ?? m.channel ?? "群"}`} at={it.at} avatar="AI">
                  <div className="rounded-lg rounded-tr-sm bg-[#d6e8ff] px-2.5 py-1.5 text-xs leading-relaxed whitespace-pre-wrap text-zinc-900 dark:bg-blue-900/60 dark:text-zinc-100">
                    {m.title && <div className="font-semibold">{m.title}</div>}
                    {m.text}
                  </div>
                </Bubble>
              );
            }
            return (
              <Bubble key={it.key} side="left" name={`${it.sender} · ${it.tag}`} at={it.at} avatar={it.sender.slice(0, 1)}>
                <div className="rounded-lg rounded-tl-sm bg-white px-2.5 py-1.5 text-xs leading-relaxed whitespace-pre-wrap ring-1 ring-zinc-200 dark:bg-zinc-800 dark:ring-zinc-700">
                  {it.text}
                </div>
              </Bubble>
            );
          })
        )}
      </div>
    </div>
  );
}
