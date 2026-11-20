import { useMemo, useState } from "react";
import type { Snapshot, StateHistoryRow } from "../types";
import { fmtDateTime, parseJsonText, parseValue, preview, valueToText, waitOnText } from "../lib/format";
import { Badge, Button, Empty, Panel } from "./ui";

type Ns = "memory" | "business";

interface Props {
  snap: Snapshot;
  busy: (key: string) => boolean;
  onSave: (ns: Ns, key: string, value: unknown) => Promise<boolean>;
  onResume: (note: string) => void;
}

const SUGGESTIONS: Record<string, { key: string; value: string }[]> = {
  tech: [
    { key: "pr_rules", value: "空值保护统一用可选链 + 默认值，禁止非空断言 `!`；修 bug 必须同时补单元测试" },
    { key: "pr_reviewers", value: "orders 模块的 PR 需 @订单组 review" },
  ],
  finance: [
    { key: "rule.packaging_fee", value: "供应商包装费 ≤ 20 元视同运杂费，随单核销；超过 20 元需采购负责人确认" },
    { key: "rule.freight", value: "采购单约定「运费实报实销」时，凭物流单据全额核销运费" },
  ],
};

interface Entry {
  ns: Ns;
  key: string;
  value: unknown;
  version: number;
  updatedBy: string | null;
  updatedAt: number | null;
}

function entries(snap: Snapshot): Entry[] {
  const hist = new Map<string, StateHistoryRow[]>();
  for (const h of snap.memoryHistory) {
    const k = `${h.ns}/${h.key}`;
    hist.set(k, [...(hist.get(k) ?? []), h]);
  }
  const out: Entry[] = [];
  for (const ns of ["memory", "business"] as const) {
    for (const [key, value] of Object.entries(snap[ns] ?? {})) {
      const hs = hist.get(`${ns}/${key}`) ?? [];
      const last = hs[hs.length - 1];
      out.push({ ns, key, value, version: hs.length || 1, updatedBy: last?.actor ?? null, updatedAt: last?.at ?? null });
    }
  }
  return out;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isScalar = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);
const cell = (v: unknown) => (isScalar(v) ? String(v ?? "—") : preview(v, 80));

/** Structured, read-only rendering for common value shapes; falls back to pretty JSON. */
function ValueView({ value }: { value: unknown }) {
  if (typeof value === "string" && /^[A-Z][A-Z0-9_]{2,}$/.test(value)) {
    return (
      <div className="mt-1">
        <Badge tone="orange">{value}</Badge>
      </div>
    );
  }
  // array of records → compact table (e.g. evidence lists)
  if (Array.isArray(value) && value.length && value.every(isPlainObject)) {
    const cols = [...new Set(value.flatMap((r) => Object.keys(r)))].slice(0, 5);
    return (
      <div className="scroll-thin mt-1 max-h-56 overflow-auto rounded ring-1 ring-zinc-200 dark:ring-zinc-800">
        <table className="w-full text-left text-[11px]">
          <thead className="bg-zinc-50 text-zinc-500 dark:bg-zinc-900">
            <tr>
              <th className="w-6 px-2 py-1 font-medium">#</th>
              {cols.map((c) => (
                <th key={c} className="px-2 py-1 font-mono font-medium">{c}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {value.map((r, i) => (
              <tr key={i}>
                <td className="px-2 py-1 text-zinc-400 tabular-nums">{i + 1}</td>
                {cols.map((c) => (
                  <td key={c} className="px-2 py-1 align-top">{cell(r[c])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  // flat record of scalars → key/value grid
  if (isPlainObject(value) && Object.keys(value).length <= 12 && Object.values(value).every(isScalar)) {
    return (
      <dl className="mt-1 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 rounded bg-zinc-50 px-2 py-1 text-[11px] dark:bg-zinc-900">
        {Object.entries(value).map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="font-mono text-zinc-500">{k}</dt>
            <dd className="font-mono tabular-nums">{String(v)}</dd>
          </div>
        ))}
      </dl>
    );
  }
  if (typeof value === "string" && value.length <= 80) return <div className="mt-0.5 text-xs leading-relaxed">{value}</div>;
  return (
    <pre className="scroll-thin mt-1 max-h-40 overflow-auto rounded bg-zinc-50 px-2 py-1 font-mono text-[11px] whitespace-pre-wrap text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300">
      {valueToText(value)}
    </pre>
  );
}

function EntryRow({ e, busy, onSave }: { e: Entry; busy: boolean; onSave: Props["onSave"] }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  return (
    <li className="px-3 py-2">
      <div className="flex items-center gap-1.5">
        <code className={`font-mono text-[12px] font-semibold ${e.ns === "memory" ? "text-teal-700 dark:text-teal-300" : "text-orange-700 dark:text-orange-300"}`}>
          {e.key}
        </code>
        <Badge title="版本号（每次写入 +1）">v{e.version}</Badge>
        <span className="truncate text-[11px] text-zinc-400">
          {e.updatedBy ?? "—"} · {fmtDateTime(e.updatedAt)}
        </span>
        {!editing && (
          <Button
            size="xs"
            variant="ghost"
            className="ml-auto"
            onClick={() => {
              setText(valueToText(e.value));
              setEditing(true);
            }}
          >
            编辑
          </Button>
        )}
      </div>
      {editing ? (
        <div className="mt-1.5 space-y-1.5">
          <textarea
            autoFocus
            rows={Math.min(10, Math.max(2, text.split("\n").length))}
            value={text}
            onChange={(ev) => setText(ev.target.value)}
            className="w-full resize-y rounded-md bg-white px-2 py-1.5 font-mono text-xs ring-1 ring-zinc-300 outline-none ring-inset focus:ring-2 focus:ring-teal-500 dark:bg-zinc-950 dark:ring-zinc-700"
          />
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-zinc-400">合法 JSON 会按结构保存，否则按字符串保存</span>
            <Button size="xs" variant="ghost" className="ml-auto" disabled={busy} onClick={() => setEditing(false)}>
              取消
            </Button>
            <Button
              size="xs"
              variant="primary"
              busy={busy}
              onClick={async () => {
                if (await onSave(e.ns, e.key, parseValue(text))) setEditing(false);
              }}
            >
              保存
            </Button>
          </div>
        </div>
      ) : (
        <ValueView value={e.value} />
      )}
    </li>
  );
}

export function MemoryTab({ snap, busy, onSave, onResume }: Props) {
  const all = useMemo(() => entries(snap), [snap]);
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [note, setNote] = useState("");
  const t = snap.task;
  const finished = t.status === "DONE" || t.status === "FAILED";
  const wantsResume = t.status === "SLEEPING" && t.waitOn?.type === "external";
  const history = [...snap.memoryHistory].reverse();
  const tk = snap.meta.taskId;

  const group = (ns: Ns) => all.filter((e) => e.ns === ns);
  const renderGroup = (ns: Ns, title: string, hint: string) => {
    const list = group(ns);
    return (
      <Panel
        title={
          <span className="flex items-center gap-1.5">
            {title}
            <Badge tone={ns === "memory" ? "teal" : "orange"}>{ns}</Badge>
          </span>
        }
        right={<span className="text-[11px] text-zinc-400">{hint}</span>}
      >
        {list.length === 0 ? (
          <div className="px-3 py-3 text-xs text-zinc-400">{ns === "memory" ? "暂无记忆规则。用下方表单写入一条，Agent 下次醒来时会读取。" : "暂无业务状态。由工具执行时写入（如案件状态、证据）。"}</div>
        ) : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {list.map((e) => (
              <EntryRow key={`${e.ns}/${e.key}`} e={e} busy={busy(`mem:${tk}:${e.ns}/${e.key}`)} onSave={onSave} />
            ))}
          </ul>
        )}
      </Panel>
    );
  };

  return (
    <div className="scroll-thin min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      <Panel>
        <div className="flex items-center gap-3 p-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold">唤醒任务</div>
            <div className="mt-0.5 text-[11px] text-zinc-500">
              {finished
                ? `任务已${t.status === "DONE" ? "完成" : "失败"}，无需唤醒。`
                : t.status === "RUNNING"
                  ? "任务正在运行。"
                  : wantsResume
                    ? `任务${waitOnText(t.waitOn)}。改完记忆后点 Resume，Agent 会带着新记忆继续。`
                    : `任务${waitOnText(t.waitOn)}；手动 Resume 会让它重新检查一次。`}
            </div>
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              disabled={finished}
              placeholder="附言（可选），会写入 transcript"
              className="mt-1.5 h-7 w-full rounded-md bg-white px-2 text-xs ring-1 ring-zinc-300 outline-none ring-inset focus:ring-2 focus:ring-violet-500 disabled:opacity-50 dark:bg-zinc-950 dark:ring-zinc-700"
            />
          </div>
          <Button
            size="lg"
            variant={wantsResume ? "primary" : "secondary"}
            className={`h-14 w-36 text-base ${wantsResume ? "pulse-ring !bg-violet-600 !text-white hover:!bg-violet-500" : ""}`}
            disabled={finished || t.status === "RUNNING"}
            busy={busy(`resume:${tk}`)}
            onClick={() => {
              onResume(note.trim());
              setNote("");
            }}
          >
            ▶ Resume
          </Button>
        </div>
      </Panel>

      {/* once the task is finished the business outcome is the headline */}
      {finished && renderGroup("business", "业务状态", "由工具写入 · 编辑需谨慎")}
      {renderGroup("memory", "记忆（规则）", "operator 可编辑 · 不会唤醒任务")}

      <Panel title="新增规则">
        <form
          className="space-y-2 p-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!key.trim()) return;
            if (await onSave("memory", key.trim(), parseValue(value))) {
              setKey("");
              setValue("");
            }
          }}
        >
          <div className="flex flex-wrap gap-1.5">
            {(SUGGESTIONS[snap.meta.domain] ?? []).map((s) => (
              <button
                key={s.key}
                type="button"
                onClick={() => {
                  setKey(s.key);
                  setValue(s.value);
                }}
                className="rounded-full bg-teal-50 px-2 py-0.5 text-[11px] text-teal-700 ring-1 ring-teal-200 hover:bg-teal-100 dark:bg-teal-950/50 dark:text-teal-300 dark:ring-teal-800"
              >
                + {s.key}
              </button>
            ))}
          </div>
          <input
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="键，例如 rule.packaging_fee"
            className="h-7 w-full rounded-md bg-white px-2 font-mono text-xs ring-1 ring-zinc-300 outline-none ring-inset focus:ring-2 focus:ring-teal-500 dark:bg-zinc-950 dark:ring-zinc-700"
          />
          <textarea
            rows={3}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="规则内容（自然语言或 JSON）"
            className="w-full resize-y rounded-md bg-white px-2 py-1.5 text-xs ring-1 ring-zinc-300 outline-none ring-inset focus:ring-2 focus:ring-teal-500 dark:bg-zinc-950 dark:ring-zinc-700"
          />
          <div className="flex justify-end">
            <Button type="submit" variant="primary" disabled={!key.trim()} busy={busy(`mem:${tk}:memory/${key.trim()}`)}>
              写入记忆
            </Button>
          </div>
        </form>
      </Panel>

      {!finished && renderGroup("business", "业务状态", "由工具写入 · 编辑需谨慎")}

      <Panel title={`变更历史 · ${history.length}`}>
        {history.length === 0 ? (
          <Empty className="py-5" icon="✱" title="还没有变更" />
        ) : (
          <ul className="divide-y divide-zinc-100 text-xs dark:divide-zinc-800">
            {history.map((h) => (
              <li key={h.id} className="flex items-start gap-2 px-3 py-1.5">
                <span className="w-24 shrink-0 font-mono text-[10.5px] text-zinc-400 tabular-nums">{fmtDateTime(h.at)}</span>
                <Badge tone={h.ns === "memory" ? "teal" : "orange"}>{h.ns}</Badge>
                <div className="min-w-0 flex-1">
                  <code className="font-mono font-semibold">{h.key}</code>
                  <span className="ml-1.5 text-[11px] text-zinc-400">by {h.actor ?? "—"}</span>
                  <div className="truncate text-[11px]">
                    {h.old_value != null && (
                      <>
                        <span className="text-rose-600 line-through dark:text-rose-400">{preview(parseJsonText(h.old_value), 60)}</span>
                        <span className="mx-1 text-zinc-400">→</span>
                      </>
                    )}
                    <span className="text-emerald-700 dark:text-emerald-400">{preview(parseJsonText(h.new_value), 90)}</span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
