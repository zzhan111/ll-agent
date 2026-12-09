import type {
  Approval, ImMessage, Overview, ServiceTimer, Snapshot, TaskRef, TimersResponse, World,
} from "./types";

export const DEFAULT_ALLOWED_GATEWAY_ORIGINS = [
  "http://127.0.0.1:4000",
  "http://localhost:4000",
] as const;

export function parseAllowedGatewayOrigins(raw?: string): string[] {
  if (!raw || !raw.trim()) return [...DEFAULT_ALLOWED_GATEWAY_ORIGINS];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const u = new URL(entry);
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        throw new Error(`invalid allowed gateway origin protocol: ${entry}`);
      }
      if (u.username || u.password) {
        throw new Error(`allowed gateway origin must not embed credentials: ${entry}`);
      }
      return u.origin;
    });
}

export function assertAllowedGatewayOrigin(
  rawUrl: string,
  allowedOrigins: readonly string[] = DEFAULT_ALLOWED_GATEWAY_ORIGINS,
): string {
  const u = new URL(rawUrl);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`GATEWAY_URL protocol not allowed: ${u.protocol}`);
  }
  if (u.username || u.password) {
    throw new Error("GATEWAY_URL must not contain credentials");
  }
  if (!allowedOrigins.includes(u.origin)) {
    throw new Error(`GATEWAY_URL origin ${u.origin} is not in allowlist (${allowedOrigins.join(", ")})`);
  }
  const pathname = u.pathname.replace(/\/+$/, "");
  return `${u.origin}${pathname}`;
}

export const GATEWAY_URL = assertAllowedGatewayOrigin(
  import.meta.env?.VITE_GATEWAY_URL ?? "http://127.0.0.1:4000",
  parseAllowedGatewayOrigins(import.meta.env?.VITE_ALLOWED_GATEWAY_ORIGINS),
);
/**
 * The console token is entered by the operator at sign-in and kept in sessionStorage for this tab only.
 * Nothing is baked into the build; only `vite dev` falls back to the local dev token for convenience.
 */
const TOKEN_KEY = "ll.consoleToken";
const DEV_TOKEN = import.meta.env?.DEV ? "dev-console-token" : null;
const storage = (): Storage | null => (typeof sessionStorage !== "undefined" ? sessionStorage : null);
export function getToken(): string | null {
  return storage()?.getItem(TOKEN_KEY) ?? DEV_TOKEN;
}
export function setToken(token: string) {
  storage()?.setItem(TOKEN_KEY, token.trim());
}
export function clearToken() {
  storage()?.removeItem(TOKEN_KEY);
}
/** The gateway decides the actor from the token; this is only sent for older gateways and is ignored. */
export const ACTOR = "console:operator";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly path: string) {
    super(message);
    this.name = "ApiError";
  }
}

function errorText(body: any, fallback: string): string {
  const e = body?.error;
  if (!e) return fallback;
  if (typeof e === "string") return e;
  if (typeof e === "object") return [e.code, e.message].filter(Boolean).join(": ") || fallback;
  return String(e);
}

/** crypto.randomUUID only exists in secure contexts (https / localhost); fall back for LAN-IP demos. */
export function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function request<T>(method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<T> {
  const token = getToken();
  if (!token) throw new ApiError("请先登录控制台", 401, path);
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let payload: string | undefined;
  if (method === "POST") {
    // Every mutating request carries a fresh requestId (header + body) so the gateway can dedupe retries.
    const requestId = (body?.requestId as string | undefined) ?? newRequestId();
    headers["content-type"] = "application/json";
    headers["x-request-id"] = requestId;
    payload = JSON.stringify({ ...body, requestId });
  }
  let res: Response;
  try {
    res = await fetch(`${GATEWAY_URL}${path}`, { method, headers, body: payload });
  } catch {
    throw new ApiError(`无法连接网关 ${GATEWAY_URL}`, 0, path);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    if (!res.ok) throw new ApiError(`${res.status} ${text.slice(0, 160)}`, res.status, path);
    throw new ApiError("网关返回了非 JSON 响应", res.status, path);
  }
  if (res.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("ll:unauthorized"));
  if (!res.ok) throw new ApiError(errorText(data, `HTTP ${res.status}`), res.status, path);
  // Hosts answer 200 {ok:false,error} for business-level refusals (e.g. TASK_DONE, OUTBOX_ALREADY_*).
  if (method === "POST" && data && data.ok === false) throw new ApiError(errorText(data, "请求被拒绝"), res.status, path);
  return data as T;
}

const enc = encodeURIComponent;
const taskPath = (t: TaskRef) => `/api/tasks/${enc(t.domain)}/${enc(t.taskId)}`;

export interface DemoResult {
  ok?: boolean;
  duplicate?: boolean;
  domain?: string;
  taskId?: string;
  [k: string]: unknown;
}

export const api = {
  session: () => request<{ ok: boolean; operator: string }>("GET", "/api/session"),
  overview: () => request<Overview>("GET", "/api/overview"),
  snapshot: (t: TaskRef) => request<Snapshot>("GET", taskPath(t)),
  approvals: async (status: "PENDING" | "ALL" = "ALL") => {
    const r = await request<Approval[] | { approvals: Approval[] }>("GET", `/api/approvals?status=${status}`);
    return Array.isArray(r) ? r : (r?.approvals ?? []);
  },
  decide: (outboxId: string, body: { action: "approve" | "reject"; note?: string; resume?: boolean }) =>
    request<{ ok: boolean }>("POST", `/api/approvals/${enc(outboxId)}/decision`, { ...body, actor: ACTOR }),
  setMemory: (t: TaskRef, key: string, value: unknown, ns: "memory" | "business" = "memory") =>
    request<{ ok: boolean; version?: number }>("POST", `${taskPath(t)}/memory`, {
      key, value, actor: ACTOR, ...(ns === "business" ? { ns } : {}),
    }),
  resume: (t: TaskRef, note?: string) => request<{ ok: boolean }>("POST", `${taskPath(t)}/resume`, { actor: ACTOR, note }),
  vendorReply: (t: TaskRef, text: string) =>
    request<{ ok: boolean }>("POST", `${taskPath(t)}/vendor-reply`, { text, from: "闲鱼回收商·老周" }),
  imMessages: async () => {
    const r = await request<any[] | { messages: any[] }>("GET", "/api/im-messages");
    return (Array.isArray(r) ? r : (r?.messages ?? [])).map(normalizeIm);
  },
  timers: async (taskId?: string): Promise<TimersResponse> => {
    const r = await request<TimersResponse | ServiceTimer[]>("GET", `/api/timers${taskId ? `?taskId=${enc(taskId)}` : ""}`);
    return Array.isArray(r) ? { timers: r } : { clock: r?.clock, timers: r?.timers ?? [] };
  },
  advanceClock: (hours: number) => request<{ ok: boolean }>("POST", "/api/clock/advance", { hours }),
  resetClock: () => request<{ ok: boolean }>("POST", "/api/clock/reset", {}),
  world: (domain: string) => request<World>("GET", `/api/world/${enc(domain)}`),
  demoSentry: () => request<DemoResult>("POST", "/api/demo/sentry", {}),
  demoFinance: () => request<DemoResult>("POST", "/api/demo/finance", {}),
};

/**
 * The gateway stores outbound IM as `{id, channel, kind: "approval_card"|"card_update"|…, toUser, payload, createdAt}`
 * where `payload` is the (DingTalk-shaped) card. Flatten it to what the UI needs; flat messages pass through.
 */
function normalizeIm(m: any): ImMessage {
  if (!m || typeof m.payload !== "object" || m.payload === null) return m as ImMessage;
  const pl = m.payload;
  const p = pl.cardData?.cardParamMap ?? {};
  const isCard = typeof m.kind === "string" && m.kind.includes("card");
  return {
    id: m.id,
    channel: m.channel,
    // card_update re-renders an existing card; the UI draws the card from /api/approvals, so only tag it
    kind: isCard ? "card" : "text",
    to: m.toUser ?? m.to,
    title: p.title ?? pl.title,
    text: typeof pl.text === "string" ? pl.text : p.summary,
    outboxId: pl.outTrackId ?? m.outboxId,
    domain: p.domain ?? m.domain,
    taskId: p.taskId ?? m.taskId,
    createdAt: m.createdAt,
  };
}
