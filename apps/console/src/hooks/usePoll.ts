import { useCallback, useEffect, useRef, useState } from "react";

export const POLL_MS = 1500;

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const on = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return visible;
}

export interface Poll<T> {
  data: T | undefined;
  error: Error | null;
  /** Consecutive failed polls (0 after any success) — lets callers ignore a single transient blip. */
  failures: number;
  loading: boolean;
  /** Fetch now (e.g. right after a mutation). */
  refresh: () => void;
}

/**
 * Polls `fn` every POLL_MS while the tab is visible and `enabled` is true.
 * `key` identifies the resource: when it changes, stale data is dropped.
 * Responses that arrive after the key changed are discarded.
 */
export function usePoll<T>(key: string | null, fn: () => Promise<T>, enabled = true): Poll<T> {
  const visible = useDocumentVisible();
  const [state, setState] = useState<{ key: string | null; data: T | undefined; error: Error | null; failures: number }>({
    key, data: undefined, error: null, failures: 0,
  });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const keyRef = useRef(key);
  keyRef.current = key;
  const [tick, setTick] = useState(0);

  const active = enabled && visible && key !== null;

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      const k = keyRef.current;
      try {
        const data = await fnRef.current();
        if (!stopped && k === keyRef.current) setState({ key: k, data, error: null, failures: 0 });
      } catch (e) {
        if (!stopped && k === keyRef.current) setState((s) => ({ ...s, key: k, error: e as Error, failures: s.key === k ? s.failures + 1 : 1 }));
      }
      if (!stopped) timer = setTimeout(run, POLL_MS);
    };
    void run();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [active, key, tick]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  const fresh = state.key === key;
  return {
    data: fresh ? state.data : undefined,
    error: fresh ? state.error : null,
    failures: fresh ? state.failures : 0,
    loading: fresh ? state.data === undefined && !state.error : true,
    refresh,
  };
}
