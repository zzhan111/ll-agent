import { Fragment, useEffect, useMemo, useRef, type ReactNode } from "react";
import type { Snapshot } from "../types";
import { buildTimeline, type TimelineItem } from "../lib/timeline";
import { fmtDateTime, fmtDuration, fmtTime, preview, sourceLabel, waitOnText } from "../lib/format";
import { EffectBadge, OutboxBadge, ReplayBadge, RiskBadge } from "./badges";
import { Badge, CodeBlock, DiffBlock, Spinner } from "./ui";

type Dot = "blue" | "zinc" | "amber" | "green" | "red" | "violet" | "sky" | "teal";
const DOT: Record<Dot, string> = {
  blue: "bg-blue-500",
  zinc: "bg-zinc-400 dark:bg-zinc-500",
  amber: "bg-amber-500",
  green: "bg-emerald-500",
  red: "bg-rose-500",
  violet: "bg-violet-500",
  sky: "bg-sky-500",
  teal: "bg-teal-500",
};

function Row({ at, dot, icon, children, dense }: { at: number; dot: Dot; icon?: string; children: ReactNode; dense?: boolean }) {
  return (
    <li className={`relative grid grid-cols-[56px_20px_1fr] gap-x-1 ${dense ? "py-0.5" : "py-1"}`}>
      <time className="pt-1 text-right font-mono text-[10.5px] text-zinc-400 tabular-nums" title={fmtDateTime(at)}>
        {fmtTime(at)}
      </time>
      <div className="relative flex justify-center">
        <span
          className={`relative z-10 mt-1 flex size-4 items-center justify-center rounded-full text-[9px] text-white ring-2 ring-white dark:ring-zinc-950 ${DOT[dot]}`}
        >
          {icon}
        </span>
      </div>
      <div className="min-w-0">{children}</div>
    </li>
  );
}

const Card = ({ children, tone = "plain" }: { children: ReactNode; tone?: "plain" | "pending" | "danger" | "ok" }) => {
  const tones = {
    plain: "bg-white ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800",
    pending: "bg-amber-50/80 ring-amber-300 dark:bg-amber-950/30 dark:ring-amber-700/60",
    danger: "bg-rose-50/80 ring-rose-300 dark:bg-rose-950/30 dark:ring-rose-800/60",
    ok: "bg-emerald-50/60 ring-emerald-200 dark:bg-emerald-950/20 dark:ring-emerald-900",
  };
  return <div className={`rounded-md px-2.5 py-1.5 ring-1 ring-inset ${tones[tone]}`}>{children}</div>;
};

const Label = ({ children }: { children: ReactNode }) => (
  <span className="text-[11px] font-semibold tracking-wide text-zinc-500 dark:text-zinc-400">{children}</span>
);

const WakeChip = () => (
  <Badge tone="violet" title="该事件唤醒了休眠中的任务">
    ☀ 唤醒
  </Badge>
);

function EventItem({ item }: { item: Extract<TimelineItem, { kind: "event" }> }) {
  const p = item.row.payload ?? {};
  const pl = p.payload ?? {};
  let icon = "↓";
  let dot: Dot = "sky";
  let title: ReactNode = p.type;
  let body: ReactNode = <span className="font-mono text-[11px] text-zinc-500">{preview(pl, 200)}</span>;
  if (p.type === "webhook.sentry") {
    icon = "!";
    dot = "red";
    title = "Sentry 告警";
    body = (
      <div className="space-y-0.5">
        <div className="font-medium text-rose-700 dark:text-rose-300">{pl.title}</div>
        <div className="flex flex-wrap gap-1.5 text-[11px] text-zinc-500">
          <Badge>service: {pl.service}</Badge>
          <Badge tone="red">{pl.level}</Badge>
          {pl.culprit && <code className="font-mono">{pl.culprit}</code>}
        </div>
      </div>
    );
  } else if (p.type === "im.message") {
    icon = "✉";
    title = `${sourceLabel(p.source)}消息 · ${pl.sender ?? "未知"}`;
    body = <div className="whitespace-pre-wrap">{pl.text}</div>;
  } else if (p.type === "timer.fired") {
    icon = "⏰";
    dot = "violet";
    title = "定时器触发";
    body = (
      <div className="text-[11px] text-zinc-500">
        <code className="font-mono">{pl.timerId}</code> · 计划 {fmtDateTime(pl.scheduledFor)} · 实际 {fmtDateTime(pl.firedAt)}
        {pl.payload?.reason && <div className="text-zinc-600 dark:text-zinc-400">原因：{pl.payload.reason}</div>}
      </div>
    );
  } else if (p.type === "vendor.reply") {
    icon = "✉";
    dot = "teal";
    title = `供应商回复 · ${pl.from ?? "供应商"}`;
    body = <div className="whitespace-pre-wrap">{pl.text}</div>;
  }
  return (
    <Row at={item.at} dot={dot} icon={icon}>
      <Card>
        <div className="mb-0.5 flex items-center gap-1.5">
          <Label>{title}</Label>
          <Badge>{sourceLabel(p.source)}</Badge>
          {item.wake && <WakeChip />}
        </div>
        {body}
      </Card>
    </Row>
  );
}

function AssistantItem({ item }: { item: Extract<TimelineItem, { kind: "assistant" }> }) {
  const p = item.row.payload ?? {};
  const calls: { tool: string }[] = p.toolCalls ?? [];
  return (
    <Row at={item.at} dot="zinc" icon="◆">
      <div className="px-0.5 py-0.5">
        <div className="flex items-center gap-1.5">
          <Label>Agent</Label>
          {calls.length > 0 && <span className="text-[11px] text-zinc-400">→ 调用 {calls.map((c) => c.tool).join("、")}</span>}
        </div>
        {p.content && <div className="mt-0.5 leading-relaxed whitespace-pre-wrap text-zinc-800 dark:text-zinc-200">{p.content}</div>}
      </div>
    </Row>
  );
}

function ToolItem({ item }: { item: Extract<TimelineItem, { kind: "tool" }> }) {
  const ip = item.intent.payload ?? {};
  const tool = item.effect?.tool ?? ip.tool;
  const args = item.effect?.args ?? ip.args;
  const risk = item.effect?.risk ?? ip.risk ?? "write";
  const res = item.result?.payload;
  const ob = item.outbox;
  const state = item.effect?.state;
  const pending = ob?.status === "PENDING";
  const tone = pending ? "pending" : state === "ERROR" || state === "INTERRUPTED" ? "danger" : "plain";
  const rejected = res && res.ok === false && res.error === "REJECTED_BY_HUMAN";
  return (
    <Row at={item.at} dot={pending ? "amber" : state === "DONE" ? "green" : state === "INTERRUPTED" || state === "ERROR" ? "red" : risk === "write" ? "amber" : "blue"} icon={risk === "write" ? "✎" : "⌕"}>
      <Card tone={tone}>
        <div className="flex flex-wrap items-center gap-1.5">
          <code className="font-mono text-[12px] font-semibold">{tool}</code>
          <RiskBadge risk={risk} />
          {item.effect && <ReplayBadge replay={item.effect.replay} />}
          {state && <EffectBadge state={state} />}
          {ob && <OutboxBadge status={ob.status} />}
          {item.effect && item.effect.attempts > 1 && (
            <Badge tone="orange" title="effect.attempts">
              第 {item.effect.attempts} 次尝试
            </Badge>
          )}
        </div>
        <div className="mt-1 truncate font-mono text-[11px] text-zinc-500" title={preview(args, 2000)}>
          {preview(args, 160)}
        </div>
        {pending && (
          <div className="mt-1 text-[11px] font-medium text-amber-800 dark:text-amber-300">
            ⏸ 被 Outbox 拦截，等待人工审批（{ob.id}）→ 右侧「审批」
          </div>
        )}
        {res && !rejected && (
          <div className={`mt-1 truncate font-mono text-[11px] ${res.ok ? "text-emerald-700 dark:text-emerald-400" : "text-rose-700 dark:text-rose-400"}`}>
            {res.ok ? "✓ " : "✗ "}
            {preview(res.ok ? res.result : res.error, 160)}
          </div>
        )}
        {rejected && (
          <div className="mt-1 text-[11px] text-rose-700 dark:text-rose-400">
            ✗ 被 {res.decidedBy ?? "审批人"} 拒绝{res.note ? `：「${res.note}」` : ""}
          </div>
        )}
        <details className="group mt-1">
          <summary className="cursor-pointer text-[11px] text-zinc-400 select-none hover:text-zinc-600 dark:hover:text-zinc-300">
            详情 · <code className="font-mono">{item.intent.callId}</code>
          </summary>
          <div className="mt-1 space-y-1.5">
            {typeof args?.diff === "string" ? (
              <>
                <CodeBlock value={{ ...args, diff: "（见下方 diff）" }} />
                <DiffBlock diff={args.diff} />
              </>
            ) : (
              <CodeBlock value={args} />
            )}
            {res && <CodeBlock value={res} />}
            {item.effect && (
              <div className="font-mono text-[10.5px] text-zinc-400">idempotencyKey: {item.effect.idempotencyKey}</div>
            )}
          </div>
        </details>
      </Card>
    </Row>
  );
}

function SleepItem({ item }: { item: Extract<TimelineItem, { kind: "sleep" }> }) {
  if (item.current) {
    return (
      <Row at={item.at} dot="violet" icon="☾">
        <div className="rounded-md border border-dashed border-violet-400 bg-violet-50 px-2.5 py-1.5 text-xs font-medium text-violet-800 dark:border-violet-700 dark:bg-violet-950/40 dark:text-violet-200">
          休眠中 · {waitOnText(item.waitOn)}
          <span className="ml-2 font-normal text-violet-600/80 dark:text-violet-300/70">进程可退出，状态已全部落盘</span>
        </div>
      </Row>
    );
  }
  return (
    <Row at={item.at} dot="violet" icon="☾" dense>
      <div className="flex items-center gap-2 pt-0.5 text-[11px] text-violet-700 dark:text-violet-300">
        <span className="font-medium">休眠</span>
        <span className="text-violet-600/80 dark:text-violet-300/70">{waitOnText(item.waitOn)}</span>
        <span className="h-px flex-1 border-t border-dashed border-violet-300 dark:border-violet-800" />
      </div>
    </Row>
  );
}

function Item({ item }: { item: TimelineItem }) {
  switch (item.kind) {
    case "event":
      return <EventItem item={item} />;
    case "assistant":
      return <AssistantItem item={item} />;
    case "tool":
      return <ToolItem item={item} />;
    case "interrupted": {
      const p = item.row.payload ?? {};
      return (
        <Row at={item.at} dot="red" icon="⚡">
          <Card tone="danger">
            <div className="flex flex-wrap items-center gap-1.5">
              <Label>INTERRUPTED</Label>
              <code className="font-mono text-[12px] font-semibold">{p.tool}</code>
              {item.effect && <ReplayBadge replay={item.effect.replay} />}
              <Badge tone="red">尝试 {p.attempts}</Badge>
            </div>
            <div className="mt-1 text-[11px] leading-relaxed text-rose-800 dark:text-rose-300">{p.message}</div>
            <div className="mt-0.5 font-mono text-[10.5px] text-zinc-400">idempotencyKey: {p.idempotencyKey}</div>
          </Card>
        </Row>
      );
    }
    case "decision": {
      const o = item.outbox;
      const approved = o.status !== "REJECTED";
      return (
        <Row at={item.at} dot={approved ? "green" : "red"} icon={approved ? "✓" : "✗"}>
          <Card tone={approved ? "ok" : "danger"}>
            <div className="flex flex-wrap items-center gap-1.5">
              <Label>{approved ? "审批通过" : "审批拒绝"}</Label>
              <span className="text-[11px] text-zinc-600 dark:text-zinc-400">
                {o.decidedBy ?? "审批人"} · <code className="font-mono">{o.tool}</code> · <code className="font-mono">{o.id}</code>
              </span>
              {item.wake && <WakeChip />}
            </div>
            {o.decisionNote && <div className="mt-0.5 text-xs">纠偏意见：「{o.decisionNote}」</div>}
          </Card>
        </Row>
      );
    }
    case "resume": {
      const p = item.row.payload ?? {};
      return (
        <Row at={item.at} dot="violet" icon="▶">
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <Label>人工 Resume</Label>
            <span className="text-[11px] text-zinc-500">{p.actor}</span>
            <WakeChip />
            {p.note && <span className="text-xs">「{p.note}」</span>}
          </div>
        </Row>
      );
    }
    case "memory": {
      const p = item.row.payload ?? {};
      return (
        <Row at={item.at} dot="teal" icon="✱" dense>
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs">
            <Label>记忆写入</Label>
            <code className="font-mono font-semibold text-teal-700 dark:text-teal-300">{p.key}</code>
            <span className="text-zinc-400">=</span>
            <span className="min-w-0 truncate">{preview(p.value, 100)}</span>
            <Badge>v{p.version}</Badge>
            <span className="text-[11px] text-zinc-400">by {p.actor}</span>
          </div>
        </Row>
      );
    }
    case "system":
      return (
        <Row at={item.at} dot="zinc" icon="·" dense>
          <div className="pt-0.5 font-mono text-[11px] text-zinc-500">system · {preview(item.row.payload, 200)}</div>
        </Row>
      );
    case "orphan_result":
      return (
        <Row at={item.at} dot="zinc" icon="↩" dense>
          <div className="pt-0.5 font-mono text-[11px] text-zinc-500">tool_result · {preview(item.row.payload, 200)}</div>
        </Row>
      );
    case "sleep":
      return <SleepItem item={item} />;
    case "running":
      return (
        <Row at={item.at} dot="blue" icon="">
          <div className="flex items-center gap-2 pt-0.5 text-xs text-blue-700 dark:text-blue-300">
            <Spinner /> 运行中…
          </div>
        </Row>
      );
    case "terminal":
      return item.status === "DONE" ? (
        <Row at={item.at} dot="green" icon="■">
          <div className="rounded-md bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white dark:bg-emerald-700">任务完成 · DONE</div>
        </Row>
      ) : (
        <Row at={item.at} dot="red" icon="■">
          <Card tone="danger">
            <Label>任务失败 · FAILED</Label>
            {item.error && <div className="mt-0.5 font-mono text-[11px]">{item.error}</div>}
          </Card>
        </Row>
      );
  }
}

const dayKey = (ms: number) => new Date(ms).toDateString();

/** Virtual time can jump days (clock fast-forward): make the jump visible instead of only HH:MM:SS. */
function DayDivider({ at, gapMs }: { at: number; gapMs: number }) {
  const d = new Date(at);
  return (
    <li className="relative z-10 my-1.5 flex items-center gap-2 pl-[40px]">
      <span className="rounded-full bg-zinc-100 px-2 py-0.5 font-mono text-[10.5px] text-zinc-500 ring-1 ring-zinc-200 dark:bg-zinc-900 dark:text-zinc-400 dark:ring-zinc-800">
        {d.getMonth() + 1} 月 {d.getDate()} 日
      </span>
      {gapMs > 3600_000 && <span className="text-[10.5px] text-violet-600 dark:text-violet-400">⏩ 时间推进 {fmtDuration(gapMs)}</span>}
    </li>
  );
}

export function Timeline({ snap }: { snap: Snapshot }) {
  const items = useMemo(() => buildTimeline(snap), [snap]);
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const taskId = snap.meta.taskId;

  useEffect(() => {
    stick.current = true;
  }, [taskId]);
  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items.length, taskId]);

  return (
    <div
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
      className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 py-3"
    >
      <ol className="relative before:absolute before:top-2 before:bottom-2 before:left-[70px] before:w-px before:bg-zinc-200 dark:before:bg-zinc-800">
        {items.map((it, i) => {
          const day = dayKey(it.at);
          const prev = i > 0 ? dayKey(items[i - 1]!.at) : null;
          return (
            <Fragment key={it.key}>
              {prev !== null && day !== prev && <DayDivider at={it.at} gapMs={it.at - items[i - 1]!.at} />}
              <Item item={it} />
            </Fragment>
          );
        })}
      </ol>
    </div>
  );
}
