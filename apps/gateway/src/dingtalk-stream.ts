export interface DingTalkCardTransport {
  /** `target` is the approval group's openConversationId. */
  deliverCard(card: any, target: string): Promise<{ cardRef?: string }>;
  updateCard(card: any): Promise<void>;
}

export interface LiveCardTransportOptions {
  clientId: string;
  clientSecret: string;
  apiBase?: string;
  /** The card template id registered on the DingTalk open platform (required for live delivery). */
  cardTemplateId?: string;
  /** Robot code that delivers the card into the group. Default: the app's clientId (AppKey). */
  robotCode?: string;
  fetch?: typeof fetch;
  clock?: () => number;
  timeoutMs?: number;
}

export function createLiveDingTalkCardTransport(opts: LiveCardTransportOptions): DingTalkCardTransport {
  const apiBase = (opts.apiBase ?? "https://api.dingtalk.com").replace(/\/+$/, "");
  const rawFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const doFetch = (url: string, init: RequestInit) => rawFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const now = opts.clock ?? Date.now;
  let cachedToken: { token: string; expiresAt: number } | null = null;

  async function getAccessToken(): Promise<string> {
    const t = now();
    if (cachedToken && cachedToken.expiresAt > t + 30_000) {
      return cachedToken.token;
    }
    const r = await doFetch(`${apiBase}/v1.0/oauth2/accessToken`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey: opts.clientId, appSecret: opts.clientSecret }),
    });
    const body = (await r.json().catch(() => ({}))) as { accessToken?: string; expireIn?: number };
    if (!r.ok || !body.accessToken) {
      throw new Error(`dingtalk accessToken failed (${r.status})`);
    }
    cachedToken = {
      token: body.accessToken,
      expiresAt: t + (typeof body.expireIn === "number" ? body.expireIn * 1000 : 7200_000),
    };
    return cachedToken.token;
  }

  return {
    async deliverCard(card: any, target: string) {
      if (!target) throw new Error("dingtalk card delivery needs an approval conversation id");
      const token = await getAccessToken();
      const body = {
        cardTemplateId: opts.cardTemplateId ?? card.cardTemplateId,
        outTrackId: card.outTrackId,
        callbackType: "STREAM",
        cardData: card.cardData,
        openSpaceId: `dtv1.card//IM_GROUP.${target}`,
        imGroupOpenSpaceModel: card.imGroupOpenSpaceModel ?? { supportForward: false },
        imGroupOpenDeliverModel: { robotCode: opts.robotCode || opts.clientId },
      };
      const r = await doFetch(`${apiBase}/v1.0/card/instances/createAndDeliver`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-acs-dingtalk-access-token": token,
        },
        body: JSON.stringify(body),
      });
      const text = await r.text().catch(() => "");
      if (!r.ok) throw new Error(`dingtalk createAndDeliver failed (${r.status}): ${text.slice(0, 200)}`);
      // 200 with success:false / failed deliverResults is still a failed delivery.
      let res: any = {};
      try {
        res = text ? JSON.parse(text) : {};
      } catch {
        /* keep {} */
      }
      const failed = (res.result?.deliverResults ?? []).filter((d: any) => d?.success === false);
      if (res.success === false || failed.length) {
        throw new Error(`dingtalk createAndDeliver rejected: ${text.slice(0, 200)}`);
      }
      return { cardRef: String(card.outTrackId ?? "") };
    },
    async updateCard(card: any) {
      const token = await getAccessToken();
      const r = await doFetch(`${apiBase}/v1.0/card/instances`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-acs-dingtalk-access-token": token,
        },
        body: JSON.stringify({
          outTrackId: card.outTrackId,
          cardData: card.cardData,
        }),
      });
      const text = await r.text().catch(() => "");
      if (!r.ok) throw new Error(`dingtalk updateCard failed (${r.status}): ${text.slice(0, 200)}`);
      let res: any = {};
      try {
        res = text ? JSON.parse(text) : {};
      } catch {
        /* keep {} */
      }
      if (res.success === false) throw new Error(`dingtalk updateCard rejected: ${text.slice(0, 200)}`);
    },
  };
}

export interface StreamSocket {
  onopen?: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface DingTalkStreamFrame {
  specVersion?: string;
  type: "SYSTEM" | "EVENT" | "CALLBACK" | string;
  headers: {
    appId?: string;
    connectionId?: string;
    contentType?: string;
    messageId: string;
    time?: string;
    topic: string;
    [k: string]: unknown;
  };
  data: unknown;
}

export interface DingTalkStreamClientOptions {
  clientId: string;
  clientSecret: string;
  apiBase?: string;
  fetch?: typeof fetch;
  createWebSocket?: (url: string) => StreamSocket;
  onBotMessage: (payload: any, headers: DingTalkStreamFrame["headers"]) => Promise<unknown> | unknown;
  onCardCallback: (payload: any, headers: DingTalkStreamFrame["headers"]) => Promise<unknown> | unknown;
  log?: (msg: string) => void;
  /** Base reconnect delay; doubles per consecutive failure up to `maxReconnectDelayMs`, with jitter. 0 disables. */
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  timeoutMs?: number;
  random?: () => number;
}

const DEFAULT_SUBSCRIPTIONS = [
  { type: "EVENT", topic: "*" },
  { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
  { type: "CALLBACK", topic: "/v1.0/card/instances/callback" },
];

export class DingTalkStreamClient {
  private readonly apiBase: string;
  private readonly doFetch: typeof fetch;
  private readonly createWs: (url: string) => StreamSocket;
  private readonly log: (msg: string) => void;
  private readonly reconnectDelayMs: number;
  private ws: StreamSocket | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;

  constructor(private readonly opts: DingTalkStreamClientOptions) {
    this.apiBase = (opts.apiBase ?? "https://api.dingtalk.com").replace(/\/+$/, "");
    const rawFetch = opts.fetch ?? fetch;
    const timeoutMs = opts.timeoutMs ?? 10_000;
    this.doFetch = ((url: any, init: RequestInit = {}) => rawFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })) as typeof fetch;
    this.createWs = opts.createWebSocket ?? ((url) => new WebSocket(url) as unknown as StreamSocket);
    this.log = opts.log ?? (() => {});
    this.reconnectDelayMs = opts.reconnectDelayMs ?? 3000;
  }

  async openConnection(): Promise<{ endpoint: string; ticket: string }> {
    const r = await this.doFetch(`${this.apiBase}/v1.0/gateway/connections/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientId: this.opts.clientId,
        clientSecret: this.opts.clientSecret,
        subscriptions: DEFAULT_SUBSCRIPTIONS,
        ua: "ll-agent-gateway/1.0",
      }),
    });
    const body = (await r.json().catch(() => ({}))) as { endpoint?: string; ticket?: string };
    if (!r.ok || !body.endpoint || !body.ticket) {
      throw new Error(`dingtalk gateway/connections/open failed (${r.status})`);
    }
    return { endpoint: body.endpoint, ticket: body.ticket };
  }

  /** Connects once; any later failure (open call or socket close) schedules a reconnect until `stop()`. */
  async start(): Promise<void> {
    this.stopped = false;
    try {
      await this.connect();
    } catch (e) {
      this.scheduleReconnect(e);
      throw e;
    }
  }

  private async connect(): Promise<void> {
    const { endpoint, ticket } = await this.openConnection();
    if (this.stopped) return;
    const sep = endpoint.includes("?") ? "&" : "?";
    const ws = this.createWs(`${endpoint}${sep}ticket=${encodeURIComponent(ticket)}`);
    this.ws = ws;
    // Backoff resets only once the socket is really open; a handshake refused right away keeps growing it.
    ws.onopen = () => {
      this.failures = 0;
    };
    ws.onmessage = (ev) => {
      void this.handleFrame(ev.data).catch((e) => this.log(`[dingtalk-stream] frame error: ${(e as Error).message}`));
    };
    ws.onerror = () => {
      this.log("[dingtalk-stream] websocket error");
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.scheduleReconnect(new Error("socket closed"));
    };
  }

  private scheduleReconnect(cause: unknown) {
    if (this.stopped || this.reconnectDelayMs <= 0 || this.reconnectTimer) return;
    const max = this.opts.maxReconnectDelayMs ?? 60_000;
    const base = Math.min(max, this.reconnectDelayMs * 2 ** Math.min(this.failures, 16));
    const delay = Math.round(base / 2 + (this.opts.random ?? Math.random)() * (base / 2));
    this.failures++;
    this.log(`[dingtalk-stream] reconnecting in ${delay}ms (${(cause as Error)?.message ?? cause})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      this.connect().catch((e) => this.scheduleReconnect(e));
    }, delay);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  private sendAck(messageId: string, data: unknown, code = 200, message = "OK") {
    if (!this.ws) return;
    this.ws.send(
      JSON.stringify({
        code,
        headers: { contentType: "application/json", messageId },
        message,
        data: typeof data === "string" ? data : JSON.stringify(data ?? { ok: true }),
      }),
    );
  }

  async handleFrame(raw: unknown): Promise<void> {
    const text =
      typeof raw === "string"
        ? raw
        : raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)
          ? Buffer.from(raw instanceof ArrayBuffer ? raw : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)).toString("utf8")
          : String(raw ?? "");
    if (!text) return;
    const frame = JSON.parse(text) as DingTalkStreamFrame;
    const messageId = frame.headers?.messageId ?? "";
    const topic = frame.headers?.topic ?? "";

    if (frame.type === "SYSTEM") {
      if (topic === "ping") {
        this.sendAck(messageId, frame.data);
      } else if (topic === "disconnect") {
        this.ws?.close();
      }
      return;
    }

    if (frame.headers?.appId && frame.headers.appId !== this.opts.clientId) {
      this.log(`[dingtalk-stream] dropping frame for foreign appId ${frame.headers.appId}`);
      return;
    }
    const payload = typeof frame.data === "string" ? JSON.parse(frame.data) : frame.data;
    const isBot = frame.type === "CALLBACK" && topic === "/v1.0/im/bot/messages/get";
    const isCard = frame.type === "CALLBACK" && topic === "/v1.0/card/instances/callback";
    if (isBot || isCard) {
      // A handler that throws (e.g. the host is down) gets a non-200 ACK so DingTalk redelivers instead of
      // the message being silently dropped; redelivery is deduped on the business msgId/callbackId.
      try {
        const res = await (isBot ? this.opts.onBotMessage : this.opts.onCardCallback)(payload, frame.headers);
        this.sendAck(messageId, (isCard && res) || { ok: true });
      } catch (e) {
        this.log(`[dingtalk-stream] handler failed: ${(e as Error).message}`);
        this.sendAck(messageId, { ok: false }, 500, String((e as Error).message).slice(0, 200));
      }
      return;
    }
    if (messageId) {
      this.sendAck(messageId, { ok: true });
    }
  }
}
