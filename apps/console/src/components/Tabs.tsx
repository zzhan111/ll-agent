import type { ReactNode } from "react";

export type TabId = "approvals" | "memory" | "time" | "audit";
export const TAB_IDS: TabId[] = ["approvals", "memory", "time", "audit"];

export function Tabs({ tab, onTab, items }: { tab: TabId; onTab: (t: TabId) => void; items: { id: TabId; label: string; badge?: ReactNode }[] }) {
  return (
    <nav className="flex shrink-0 gap-1 border-b border-zinc-200 bg-white px-2 dark:border-zinc-800 dark:bg-zinc-900/60" role="tablist">
      {items.map((it) => {
        const active = it.id === tab;
        return (
          <button
            key={it.id}
            role="tab"
            aria-selected={active}
            type="button"
            onClick={() => onTab(it.id)}
            className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium transition-colors ${
              active
                ? "border-zinc-900 text-zinc-900 dark:border-zinc-100 dark:text-zinc-100"
                : "border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300"
            }`}
          >
            {it.label}
            {it.badge}
          </button>
        );
      })}
    </nav>
  );
}
