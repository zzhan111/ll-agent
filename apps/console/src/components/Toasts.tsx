import { useToast } from "../hooks/toast";

export function Toasts() {
  const { toasts, dismiss } = useToast();
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-80 flex-col gap-2" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          role={t.tone === "error" ? "alert" : "status"}
          className={`pointer-events-auto rounded-lg px-3 py-2 text-xs shadow-lg ring-1 ${
            t.tone === "error"
              ? "bg-rose-50 text-rose-900 ring-rose-300 dark:bg-rose-950 dark:text-rose-100 dark:ring-rose-800"
              : t.tone === "success"
                ? "bg-emerald-50 text-emerald-900 ring-emerald-300 dark:bg-emerald-950 dark:text-emerald-100 dark:ring-emerald-800"
                : "bg-white text-zinc-900 ring-zinc-200 dark:bg-zinc-900 dark:text-zinc-100 dark:ring-zinc-700"
          }`}
        >
          <div className="flex items-start gap-2">
            <span aria-hidden>{t.tone === "error" ? "⚠" : t.tone === "success" ? "✓" : "ℹ"}</span>
            <div className="min-w-0 flex-1">
              <div className="font-semibold">{t.title}</div>
              {t.detail && <div className="mt-0.5 font-mono text-[11px] break-all opacity-80">{t.detail}</div>}
            </div>
            <button type="button" onClick={() => dismiss(t.id)} className="opacity-50 hover:opacity-100" aria-label="关闭">
              ✕
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
