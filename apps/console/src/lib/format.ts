import type { Domain, TaskStatus, WaitOn } from "../types";

const pad = (n: number) => String(n).padStart(2, "0");

export function fmtTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function fmtDateTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  const d = new Date(ms);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${fmtTime(ms)}`;
}

/** Compact duration: "2 天 3 小时", "3 小时 12 分", "4 分 05 秒", "12 秒". */
export function fmtDuration(ms: number): string {
  const neg = ms < 0;
  let s = Math.floor(Math.abs(ms) / 1000);
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const out = d ? `${d} 天 ${h} 小时` : h ? `${h} 小时 ${m} 分` : m ? `${m} 分 ${pad(s)} 秒` : `${s} 秒`;
  return neg ? `-${out}` : out;
}

export function fmtAgo(ms: number, now: number): string {
  const diff = now - ms;
  if (diff < 5_000) return "刚刚";
  return `${fmtDuration(diff)}前`;
}

export function fmtOffset(offsetMs: number): string {
  if (!offsetMs) return "未偏移";
  const h = offsetMs / 3600_000;
  return `${offsetMs > 0 ? "+" : ""}${Number.isInteger(h) ? h : h.toFixed(1)} 小时`;
}

export function pretty(v: unknown): string {
  if (v === undefined) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

export function preview(v: unknown, max = 120): string {
  let s: string;
  if (typeof v === "string") s = v;
  else {
    try {
      s = JSON.stringify(v) ?? "";
    } catch {
      s = String(v);
    }
  }
  s = s.replace(/\s+/g, " ");
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Parse operator input: valid JSON becomes structured, anything else stays a string. */
export function parseValue(text: string): unknown {
  const t = text.trim();
  if (!t) return "";
  if (/^[[{"]|^(true|false|null|-?\d)/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      /* plain text */
    }
  }
  return text;
}

export function valueToText(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v, null, 2);
}

export function parseJsonText(s: string | null | undefined): unknown {
  if (s == null) return null;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export const domainLabel = (d: Domain) => (d === "tech" ? "技术域" : d === "finance" ? "财务域" : d);
export const templateLabel = (t: string) =>
  t === "sre-guard" ? "SRE-Guard" : t === "ap-reconciler" ? "AP-Reconciler" : t;

export const statusLabel: Record<TaskStatus, string> = {
  RUNNING: "运行中",
  SLEEPING: "休眠",
  DONE: "完成",
  FAILED: "失败",
};

/** Well-known `waitOn.ref` values for external waits (anything else is shown raw). */
const EXTERNAL_REFS: Record<string, string> = {
  ruling: "人工裁定",
  vendor_reply: "供应商回复",
  "vendor.reply": "供应商回复",
};

/** External waits that a human resolves by editing memory and pressing Resume. */
export const wantsHumanResume = (w: WaitOn | null | undefined) => w?.type === "external" && (w.ref === "resume" || w.ref === "ruling");

export function waitOnText(w: WaitOn | null | undefined): string {
  if (!w) return "";
  if (w.type === "outbox") return `等待审批 ${w.ref ? shortRef(w.ref) : ""}`.trim();
  if (w.type === "timer") return "等待定时器";
  if (w.ref === "resume") return "等待人工 Resume";
  if (w.ref && EXTERNAL_REFS[w.ref]) return `等待${EXTERNAL_REFS[w.ref]}`;
  if (w.ref) return `等待外部事件（${w.ref}）`;
  return "等待外部事件";
}

export function shortRef(id: string, n = 10): string {
  return id.length > n + 3 ? `${id.slice(0, n)}…` : id;
}

export const sourceLabel = (s: string | undefined) =>
  ({ webhook: "Webhook", dingtalk: "钉钉", wecom: "企业微信", timer: "定时器", console: "控制台" })[s ?? ""] ?? s ?? "未知来源";
