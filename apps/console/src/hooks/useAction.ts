import { useCallback, useRef, useState } from "react";
import { ApiError } from "../api";
import { useToast } from "./toast";

/**
 * Runs mutating requests with a per-key in-flight flag (buttons render disabled while busy),
 * surfaces API errors as toasts and calls `onDone` (usually a poll refresh) afterwards.
 */
export function useAction(onDone?: () => void) {
  const { push } = useToast();
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const inflight = useRef(new Set<string>());

  const run = useCallback(
    async <T,>(key: string, fn: () => Promise<T>, success?: string): Promise<T | undefined> => {
      if (inflight.current.has(key)) return undefined;
      inflight.current.add(key);
      setBusy((b) => ({ ...b, [key]: true }));
      try {
        const r = await fn();
        if (success) push({ tone: "success", title: success });
        return r;
      } catch (e) {
        const err = e as Error;
        push({
          tone: "error",
          title: "请求失败",
          detail: err instanceof ApiError ? `${err.message}${err.status ? `（HTTP ${err.status}）` : ""}` : String(err?.message ?? err),
        });
        return undefined;
      } finally {
        inflight.current.delete(key);
        setBusy((b) => {
          const { [key]: _, ...rest } = b;
          return rest;
        });
        onDone?.();
      }
    },
    [push, onDone],
  );

  const isBusy = useCallback((key: string) => !!busy[key], [busy]);
  return { run, isBusy, anyBusy: Object.keys(busy).length > 0 };
}
