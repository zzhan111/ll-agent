import { useState } from "react";
import type { ServiceTimer, Snapshot } from "../types";
import { fmtDateTime, fmtDuration, fmtOffset, parseJsonText, preview } from "../lib/format";
import { Badge, Button, Empty, Panel, type Tone } from "./ui";

export const VENDOR_PRESET = "差额 320 元：305 元运费（采购单约定运费实报实销）+ 15 元包装费";

interface Props {
  snap: Snapshot | undefined;
  timers: ServiceTimer[] | undefined;
  clockNow: number;
  offsetMs: number;
  busy: (key: string) => boolean;
  onAdvance: (hours: number) => void;
  onReset: () => void;
  onVendorReply: (text: string, busyKey: string) => Promise<boolean>;
}

const TIMER_TONE: Record<string, Tone> = { ARMED: "amber", FIRED: "green", CANCELLED: "zinc" };

export function TimeTab({ snap, timers, clockNow, offsetMs, busy, onAdvance, onReset, onVendorReply }: Props) {
  const [text, setText] = useState("");
  const list: ServiceTimer[] =
    timers ??
    (snap?.timers ?? []).map((t) => ({
      timerId: t.timer_id, taskId: snap!.meta.taskId, domain: snap!.meta.domain, fireAt: t.fire_at, status: t.status,
      payload: parseJsonText(t.payload),
    }));
  const isFinance = snap?.meta.domain === "finance";
  const finished = snap?.task.status === "DONE" || snap?.task.status === "FAILED";

  return (
    <div className="scroll-thin min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      <Panel>
        <div className="flex flex-wrap items-center gap-4 p-3">
          <div>
            <div className="text-[11px] text-zinc-500">虚拟时钟（timer-service）</div>
            <div className="font-mono text-2xl font-semibold tabular-nums">{fmtDateTime(clockNow)}</div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
              偏移 <Badge tone={offsetMs ? "violet" : "zinc"}>{fmtOffset(offsetMs)}</Badge>
              <span>真实时间 {fmtDateTime(Date.now())}</span>
            </div>
          </div>
          <div className="ml-auto flex gap-2">
            <Button variant="primary" size="lg" busy={busy("clock:advance")} onClick={() => onAdvance(72)}>
              ⏩ 快进 72 小时
            </Button>
            <Button size="lg" busy={busy("clock:reset")} disabled={!offsetMs} onClick={onReset}>
              重置时钟
            </Button>
          </div>
        </div>
      </Panel>

      <Panel title={snap ? `当前任务的定时器 · ${list.length}` : "定时器"}>
        {!snap ? (
          <Empty className="py-5" icon="⏰" title="先在左侧选择一个任务" />
        ) : list.length === 0 ? (
          <Empty className="py-5" icon="⏰" title="该任务没有定时器" hint={isFinance ? "AP-Reconciler 发出询问后会设置 72 小时提醒。" : "SRE-Guard 场景不使用定时器。"} />
        ) : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {list.map((t) => {
              const left = t.fireAt - clockNow;
              const reason = (t.payload as any)?.reason;
              return (
                <li key={t.timerId} className="flex items-center gap-3 px-3 py-2">
                  <Badge tone={TIMER_TONE[t.status] ?? "zinc"}>{t.status}</Badge>
                  <div className="min-w-0 flex-1">
                    <code className="block truncate font-mono text-[11px]" title={t.timerId}>
                      {t.timerId}
                    </code>
                    <div className="text-[11px] text-zinc-500">
                      触发时间 {fmtDateTime(t.fireAt)}
                      {reason ? ` · ${reason}` : t.payload ? ` · ${preview(t.payload, 60)}` : ""}
                    </div>
                  </div>
                  <div className="text-right font-mono text-xs tabular-nums">
                    {t.status === "ARMED" ? (
                      left > 0 ? (
                        <span className="text-amber-700 dark:text-amber-300">还剩 {fmtDuration(left)}</span>
                      ) : (
                        <span className="text-rose-600">已到期</span>
                      )
                    ) : t.status === "FIRED" ? (
                      <span className="text-emerald-700 dark:text-emerald-400">已触发{t.firedAt ? ` ${fmtDateTime(t.firedAt)}` : ""}</span>
                    ) : (
                      <span className="text-zinc-400">已取消</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      {isFinance && (
        <Panel title="模拟供应商回复" right={<span className="text-[11px] text-zinc-400">POST vendor-reply</span>}>
          <div className="space-y-2 p-3">
            <Button
              variant="primary"
              className="w-full"
              disabled={finished}
              busy={busy("vendor:preset")}
              onClick={() => onVendorReply(VENDOR_PRESET, "vendor:preset")}
            >
              模拟供应商回复：加了15元包装费
            </Button>
            <div className="text-[11px] text-zinc-500">回复内容：{VENDOR_PRESET}</div>
            <div className="flex gap-2">
              <textarea
                rows={2}
                value={text}
                onChange={(e) => setText(e.target.value)}
                disabled={finished}
                placeholder="或输入自定义回复…"
                className="min-w-0 flex-1 resize-y rounded-md bg-white px-2 py-1.5 text-xs ring-1 ring-zinc-300 outline-none ring-inset focus:ring-2 focus:ring-sky-500 disabled:opacity-50 dark:bg-zinc-950 dark:ring-zinc-700"
              />
              <Button
                className="self-end"
                disabled={!text.trim() || finished}
                busy={busy("vendor:custom")}
                onClick={async () => {
                  if (await onVendorReply(text.trim(), "vendor:custom")) setText("");
                }}
              >
                发送
              </Button>
            </div>
            {finished && <div className="text-[11px] text-zinc-400">任务已结束，不再接收回复。</div>}
          </div>
        </Panel>
      )}
    </div>
  );
}
