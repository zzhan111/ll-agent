import { useEffect, useState } from "react";
import type { AuditRow, Snapshot, World, WorldEffect } from "../types";
import { fmtDateTime, fmtTime, preview } from "../lib/format";
import { Badge, DiffBlock, Empty, Hash, Panel, type Tone } from "./ui";

const GENESIS = "0".repeat(64);

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Re-derives the kernel's hash chain in the browser: sha256(prev|actor|action|detailJSON|at). */
function useClientVerify(audit: AuditRow[]): { state: "pending" | "ok" | "broken" | "unavailable"; at?: number } {
  const [r, setR] = useState<{ state: "pending" | "ok" | "broken" | "unavailable"; at?: number }>({ state: "pending" });
  const sig = audit.length ? `${audit.length}:${audit[audit.length - 1]!.hash}` : "0";
  useEffect(() => {
    if (!crypto?.subtle) {
      setR({ state: "unavailable" });
      return;
    }
    let cancelled = false;
    (async () => {
      let prev = GENESIS;
      for (const row of audit) {
        const d = row.detail == null ? "" : JSON.stringify(row.detail);
        const h = await sha256Hex(`${prev}|${row.actor}|${row.action}|${d}|${row.at}`);
        if (row.prev_hash !== prev || row.hash !== h) {
          if (!cancelled) setR({ state: "broken", at: row.seq });
          return;
        }
        prev = row.hash;
      }
      if (!cancelled) setR({ state: "ok" });
    })();
    return () => {
      cancelled = true;
    };
  }, [sig]);
  return r;
}

const actionTone = (a: string): Tone =>
  a.startsWith("outbox.approved") || a === "effect.done"
    ? "green"
    : a.startsWith("outbox.rejected") || a.includes("interrupted") || a.includes("error") || a.includes("fail")
      ? "red"
      : a.startsWith("outbox")
        ? "amber"
        : a.includes("replay")
          ? "orange"
          : a.startsWith("event:")
            ? "sky"
            : a.startsWith("memory") || a.startsWith("business")
              ? "teal"
              : "zinc";

const outcomeTone = (o: string): Tone =>
  o === "OK" ? "green" : o === "REPLAY" || o === "CRASH" ? "orange" : o.startsWith("APPROVAL") || o === "FORBIDDEN" || o === "UNAUTHENTICATED" ? "red" : "zinc";

function WorldEffectCard({ e }: { e: WorldEffect }) {
  const p = e.payload ?? {};
  let body;
  if (e.system === "git" && e.kind === "pull_request") {
    body = (
      <>
        <div className="flex items-center gap-1.5">
          <span className="font-semibold">PR #{p.number}</span>
          <span className="truncate">{p.title}</span>
        </div>
        <div className="text-[11px] text-zinc-500">
          <code className="font-mono">{p.branch}</code>
          {p.url && (
            <>
              {" · "}
              <span className="font-mono text-sky-700 dark:text-sky-400">{p.url}</span>
            </>
          )}
        </div>
        {typeof p.diff === "string" && (
          <details className="mt-1">
            <summary className="cursor-pointer text-[11px] text-zinc-400 select-none">查看 diff</summary>
            <DiffBlock diff={p.diff} maxH="max-h-48" />
          </details>
        )}
      </>
    );
  } else if (e.system === "dingtalk") {
    body = (
      <>
        <div className="text-[11px] text-zinc-500">
          发送给 <code className="font-mono">{p.to}</code>
        </div>
        <div className="text-xs leading-relaxed whitespace-pre-wrap">{p.text}</div>
      </>
    );
  } else {
    body = <div className="font-mono text-[11px] break-all">{preview(p, 300)}</div>;
  }
  const icon = e.system === "git" ? "⑂" : e.system === "dingtalk" ? "✉" : e.system === "erp" ? "▤" : "•";
  return (
    <li className="px-3 py-2">
      <div className="mb-0.5 flex items-center gap-1.5">
        <Badge tone={e.system === "git" ? "violet" : e.system === "dingtalk" ? "sky" : "orange"}>
          {icon} {e.system} · {e.kind}
        </Badge>
        <span className="text-[11px] text-zinc-400">{fmtDateTime(e.created_at)}</span>
        <code className="ml-auto truncate font-mono text-[10.5px] text-zinc-400" title={`idempotency key: ${e.idem_key}`}>
          {e.idem_key}
        </code>
      </div>
      {body}
    </li>
  );
}

export function AuditTab({ snap, world }: { snap: Snapshot | undefined; world: World | undefined }) {
  const [onlyTask, setOnlyTask] = useState(true);
  const verify = useClientVerify(snap?.audit ?? []);
  if (!snap) return <Empty icon="🔗" title="先在左侧选择一个任务" hint="审计日志与外部世界都按任务所在的业务域展示。" />;

  const tk = snap.meta.taskId;
  const effects = (world?.effects ?? []).filter((e) => !onlyTask || e.idem_key.startsWith(`${tk}:`));
  const calls = (world?.calls ?? []).filter((c) => !onlyTask || c.task_id === tk).slice().reverse();
  const audit = [...snap.audit].reverse();

  return (
    <div className="scroll-thin min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      <Panel
        title={`外部世界 · ${snap.meta.domain === "tech" ? "Git" : "ERP / 钉钉"}（${snap.meta.domain}）`}
        right={
          <label className="flex items-center gap-1.5 text-[11px] text-zinc-500 select-none">
            <input type="checkbox" checked={onlyTask} onChange={(e) => setOnlyTask(e.target.checked)} />
            仅当前任务
          </label>
        }
      >
        <div className="border-b border-zinc-100 px-3 py-1.5 text-[11px] text-zinc-500 dark:border-zinc-800">
          这里是 mock 业务系统里<b>真正发生了</b>的事：只有经过审批、带合法凭证的写调用才会出现，且同一幂等键最多一次。
        </div>
        {world === undefined ? (
          <div className="px-3 py-3 text-xs text-zinc-400">加载中…</div>
        ) : effects.length === 0 ? (
          <Empty className="py-5" icon="🌐" title="外部系统尚无任何副作用" hint="只读调用不会改变外部世界；写操作需先在「审批」里同意。" />
        ) : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {effects.map((e) => (
              <WorldEffectCard key={e.id} e={e} />
            ))}
          </ul>
        )}
      </Panel>

      <Panel title={`Tool Proxy 调用日志 · ${calls.length}`}>
        {calls.length === 0 ? (
          <div className="px-3 py-3 text-xs text-zinc-400">暂无调用。</div>
        ) : (
          <div className="scroll-thin max-h-56 overflow-auto">
            <table className="w-full text-[11px]">
              <thead className="sticky top-0 bg-zinc-50 text-left text-zinc-500 dark:bg-zinc-900">
                <tr>
                  <th className="px-3 py-1 font-medium">时间</th>
                  <th className="px-2 py-1 font-medium">调用方</th>
                  <th className="px-2 py-1 font-medium">工具</th>
                  <th className="px-2 py-1 font-medium">结果</th>
                  <th className="px-2 py-1 font-medium">详情</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {calls.map((c) => (
                  <tr key={c.id}>
                    <td className="px-3 py-1 font-mono text-zinc-400 tabular-nums">{fmtTime(c.at)}</td>
                    <td className="px-2 py-1">{c.caller ?? "—"}</td>
                    <td className="px-2 py-1 font-mono">{c.tool ?? "—"}</td>
                    <td className="px-2 py-1">
                      <Badge tone={outcomeTone(c.outcome)}>{c.outcome}</Badge>
                    </td>
                    <td className="max-w-48 truncate px-2 py-1 font-mono text-zinc-400" title={c.detail ?? ""}>
                      {c.detail ?? ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title={`审计日志 audit_log · ${snap.audit.length}`}
        right={
          <div className="flex items-center gap-1.5">
            {snap.auditIntact ? <Badge tone="green">🔗 服务端校验：完整</Badge> : <Badge tone="red">⚠ 服务端校验：断裂</Badge>}
            {verify.state === "ok" && <Badge tone="green">浏览器复核 ✓</Badge>}
            {verify.state === "broken" && <Badge tone="red">浏览器复核：#{verify.at} 不一致</Badge>}
            {verify.state === "pending" && <Badge>复核中…</Badge>}
          </div>
        }
      >
        <div className="scroll-thin max-h-[28rem] overflow-auto">
          <table className="w-full text-[11px]">
            <thead className="sticky top-0 bg-zinc-50 text-left text-zinc-500 dark:bg-zinc-900">
              <tr>
                <th className="px-3 py-1 font-medium">#</th>
                <th className="px-2 py-1 font-medium">时间</th>
                <th className="px-2 py-1 font-medium">actor</th>
                <th className="px-2 py-1 font-medium">action</th>
                <th className="px-2 py-1 font-medium">detail</th>
                <th className="px-2 py-1 font-medium">prev → hash</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {audit.map((a) => (
                <tr key={a.seq} className={verify.state === "broken" && verify.at === a.seq ? "bg-rose-50 dark:bg-rose-950/40" : ""}>
                  <td className="px-3 py-1 text-zinc-400 tabular-nums">{a.seq}</td>
                  <td className="px-2 py-1 font-mono whitespace-nowrap text-zinc-400 tabular-nums" title={fmtDateTime(a.at)}>
                    {fmtTime(a.at)}
                  </td>
                  <td className="max-w-28 truncate px-2 py-1" title={a.actor}>
                    {a.actor}
                  </td>
                  <td className="px-2 py-1">
                    <Badge tone={actionTone(a.action)}>{a.action}</Badge>
                  </td>
                  <td className="max-w-56 truncate px-2 py-1 font-mono text-zinc-500" title={a.detail == null ? "" : JSON.stringify(a.detail)}>
                    {a.detail == null ? "" : preview(a.detail, 80)}
                  </td>
                  <td className="px-2 py-1 whitespace-nowrap">
                    <Hash value={a.prev_hash} n={6} />
                    <span className="mx-0.5 text-zinc-300 dark:text-zinc-600">→</span>
                    <Hash value={a.hash} n={6} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}
