import type { ButtonHTMLAttributes, ReactNode } from "react";
import type { Domain, TaskStatus } from "../types";
import { domainLabel, pretty, statusLabel } from "../lib/format";

export type Tone = "zinc" | "blue" | "green" | "amber" | "red" | "violet" | "sky" | "teal" | "orange";

const TONES: Record<Tone, string> = {
  zinc: "bg-zinc-100 text-zinc-700 ring-zinc-300/70 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700",
  blue: "bg-blue-50 text-blue-700 ring-blue-200 dark:bg-blue-950/60 dark:text-blue-300 dark:ring-blue-800/70",
  green: "bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-800/70",
  amber: "bg-amber-50 text-amber-800 ring-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-700/70",
  red: "bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:ring-rose-800/70",
  violet: "bg-violet-50 text-violet-700 ring-violet-200 dark:bg-violet-950/60 dark:text-violet-300 dark:ring-violet-800/70",
  sky: "bg-sky-50 text-sky-700 ring-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:ring-sky-800/70",
  teal: "bg-teal-50 text-teal-700 ring-teal-200 dark:bg-teal-950/60 dark:text-teal-300 dark:ring-teal-800/70",
  orange: "bg-orange-50 text-orange-700 ring-orange-200 dark:bg-orange-950/60 dark:text-orange-300 dark:ring-orange-800/70",
};

export function Badge({ tone = "zinc", children, className = "", title }: { tone?: Tone; children: ReactNode; className?: string; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-px text-[11px] font-medium leading-4 whitespace-nowrap ring-1 ring-inset ${TONES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export const STATUS_TONE: Record<TaskStatus, Tone> = { RUNNING: "blue", SLEEPING: "violet", DONE: "green", FAILED: "red" };

export function StatusChip({ status, size = "sm" }: { status: TaskStatus; size?: "sm" | "md" }) {
  const dot: Record<TaskStatus, string> = {
    RUNNING: "bg-blue-500 animate-pulse",
    SLEEPING: "bg-violet-500",
    DONE: "bg-emerald-500",
    FAILED: "bg-rose-500",
  };
  return (
    <Badge tone={STATUS_TONE[status]} className={size === "md" ? "px-2 py-0.5 text-xs" : ""} title={statusLabel[status]}>
      <span className={`size-1.5 rounded-full ${dot[status]}`} />
      {status}
    </Badge>
  );
}

export function DomainTag({ domain }: { domain: Domain }) {
  return <Badge tone={domain === "tech" ? "sky" : domain === "finance" ? "orange" : "zinc"}>{domainLabel(domain)}</Badge>;
}

type Variant = "primary" | "secondary" | "danger" | "ghost" | "success";
const VARIANTS: Record<Variant, string> = {
  primary: "bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white",
  secondary:
    "bg-white text-zinc-800 ring-1 ring-inset ring-zinc-300 hover:bg-zinc-50 dark:bg-zinc-900 dark:text-zinc-200 dark:ring-zinc-700 dark:hover:bg-zinc-800",
  danger: "bg-white text-rose-700 ring-1 ring-inset ring-rose-300 hover:bg-rose-50 dark:bg-zinc-900 dark:text-rose-300 dark:ring-rose-800 dark:hover:bg-rose-950/50",
  success: "bg-emerald-600 text-white hover:bg-emerald-500 dark:bg-emerald-600 dark:hover:bg-emerald-500",
  ghost: "text-zinc-600 hover:bg-zinc-200/70 dark:text-zinc-400 dark:hover:bg-zinc-800",
};

export function Button({
  variant = "secondary",
  busy,
  size = "sm",
  className = "",
  children,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean; size?: "xs" | "sm" | "lg" }) {
  const sizes = { xs: "h-6 px-2 text-[11px]", sm: "h-7 px-2.5 text-xs", lg: "h-10 px-4 text-sm" };
  return (
    <button
      type="button"
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={`inline-flex items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${sizes[size]} ${VARIANTS[variant]} ${className}`}
      {...rest}
    >
      {busy && <Spinner />}
      {children}
    </button>
  );
}

export function Spinner({ className = "size-3" }: { className?: string }) {
  return <span className={`inline-block animate-spin rounded-full border-2 border-current border-r-transparent ${className}`} />;
}

export function Empty({ title, hint, icon = "◌", className = "" }: { title: string; hint?: ReactNode; icon?: string; className?: string }) {
  return (
    <div className={`flex flex-col items-center justify-center gap-1.5 px-6 py-10 text-center ${className}`}>
      <div className="text-2xl text-zinc-300 dark:text-zinc-700">{icon}</div>
      <div className="text-sm font-medium text-zinc-600 dark:text-zinc-400">{title}</div>
      {hint && <div className="max-w-xs text-xs text-zinc-500 dark:text-zinc-500">{hint}</div>}
    </div>
  );
}

export function CodeBlock({ value, className = "", maxH = "max-h-64" }: { value: unknown; className?: string; maxH?: string }) {
  return (
    <pre
      className={`scroll-thin overflow-auto rounded-md bg-zinc-50 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-zinc-700 ring-1 ring-zinc-200 ring-inset dark:bg-zinc-900 dark:text-zinc-300 dark:ring-zinc-800 ${maxH} ${className}`}
    >
      {pretty(value)}
    </pre>
  );
}

export function DiffBlock({ diff, maxH = "max-h-72" }: { diff: string; maxH?: string }) {
  return (
    <pre className={`scroll-thin overflow-auto rounded-md bg-zinc-50 py-1.5 font-mono text-[11px] leading-[1.55] ring-1 ring-zinc-200 ring-inset dark:bg-zinc-900 dark:ring-zinc-800 ${maxH}`}>
      {diff.split("\n").map((l, i) => {
        const c = l.startsWith("+++") || l.startsWith("---")
          ? "text-zinc-500 font-semibold"
          : l.startsWith("+")
            ? "bg-emerald-100/70 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300"
            : l.startsWith("-")
              ? "bg-rose-100/70 text-rose-800 dark:bg-rose-950/50 dark:text-rose-300"
              : l.startsWith("@@")
                ? "text-sky-600 dark:text-sky-400"
                : "text-zinc-600 dark:text-zinc-400";
        return (
          <div key={i} className={`px-2 whitespace-pre ${c}`}>
            {l || " "}
          </div>
        );
      })}
    </pre>
  );
}

export function Panel({ title, right, children, className = "" }: { title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-lg bg-white ring-1 ring-zinc-200 dark:bg-zinc-900/60 dark:ring-zinc-800 ${className}`}>
      {(title || right) && (
        <header className="flex items-center justify-between gap-2 border-b border-zinc-200 px-3 py-2 dark:border-zinc-800">
          <h3 className="text-xs font-semibold tracking-wide text-zinc-700 dark:text-zinc-300">{title}</h3>
          {right}
        </header>
      )}
      {children}
    </section>
  );
}

export function Hash({ value, n = 8 }: { value: string | null | undefined; n?: number }) {
  if (!value) return <span className="text-zinc-400">—</span>;
  return (
    <code title={value} className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
      {value.slice(0, n)}
    </code>
  );
}
