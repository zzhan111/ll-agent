import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError, clearToken, GATEWAY_URL, getToken, setToken } from "../api";
import { Button, Spinner } from "./ui";

type State = { kind: "checking" } | { kind: "login"; error?: string } | { kind: "ready"; operator: string };

/** Shows the sign-in form until the gateway accepts a console token; a later 401 brings it back. */
export function AuthGate({ children }: { children: (operator: string, signOut: () => void) => ReactNode }) {
  const [state, setState] = useState<State>(getToken() ? { kind: "checking" } : { kind: "login" });
  const [token, setTokenInput] = useState("");
  const [busy, setBusy] = useState(false);

  const check = useCallback(async () => {
    const hadToken = !!(getToken() || token); // api.session may synchronously dispatch ll:unauthorized and clear it
    try {
      const s = await api.session();
      setState({ kind: "ready", operator: s.operator });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        clearToken();
        setState({ kind: "login", error: hadToken ? "令牌无效或已停用" : undefined });
      } else setState({ kind: "login", error: e instanceof Error ? e.message : String(e) });
    }
  }, [token]);

  useEffect(() => {
    if (state.kind === "checking") void check();
  }, [state.kind, check]);

  useEffect(() => {
    const onUnauthorized = () => {
      clearToken();
      setState({ kind: "login", error: "会话已失效，请重新登录" });
    };
    window.addEventListener("ll:unauthorized", onUnauthorized);
    return () => window.removeEventListener("ll:unauthorized", onUnauthorized);
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setBusy(true);
    setToken(token);
    await check();
    setBusy(false);
  };
  const signOut = () => {
    clearToken();
    setTokenInput("");
    setState({ kind: "login" });
  };

  if (state.kind === "ready") return <>{children(state.operator, signOut)}</>;
  if (state.kind === "checking")
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-zinc-500">
        <Spinner /> 正在验证控制台会话…
      </div>
    );
  return (
    <div className="flex h-full items-center justify-center bg-zinc-50 p-6 dark:bg-zinc-950">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-lg bg-white p-6 shadow-sm ring-1 ring-zinc-200 dark:bg-zinc-900 dark:ring-zinc-800">
        <div className="flex items-center gap-2">
          <div className="flex size-6 items-center justify-center rounded-md bg-zinc-900 text-xs font-bold text-white dark:bg-zinc-100 dark:text-zinc-900">◉</div>
          <h1 className="text-sm font-semibold">登录 Agent 控制台</h1>
        </div>
        <p className="text-xs leading-5 text-zinc-500">
          输入管理员分配给你的个人控制台令牌（<code className="font-mono">CONSOLE_USERS</code> 中的一项）。令牌只保存在当前标签页，关闭即失效；你的操作会以你的名字记入审计。
        </p>
        <label className="block space-y-1">
          <span className="text-xs font-medium">控制台令牌</span>
          <input
            type="password"
            autoComplete="off"
            autoFocus
            value={token}
            onChange={(e) => setTokenInput(e.target.value)}
            className="h-8 w-full rounded-md px-2 font-mono text-xs ring-1 ring-zinc-300 outline-none focus:ring-2 focus:ring-zinc-900 dark:bg-zinc-950 dark:ring-zinc-700 dark:focus:ring-zinc-300"
          />
        </label>
        {state.error && <div className="rounded bg-rose-50 px-2 py-1 text-xs text-rose-700 dark:bg-rose-950/60 dark:text-rose-300">{state.error}</div>}
        <Button type="submit" variant="primary" busy={busy} disabled={!token.trim()} className="w-full">
          登录
        </Button>
        <div className="text-[11px] text-zinc-400">网关：{GATEWAY_URL}</div>
      </form>
    </div>
  );
}
