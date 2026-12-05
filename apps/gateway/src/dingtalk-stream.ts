export interface DingTalkCardTransport {
  deliverCard(card: any, toUser: string): Promise<{ cardRef?: string }>;
  updateCard(card: any): Promise<void>;
}

export interface LiveCardTransportOptions {
  clientId: string;
  clientSecret: string;
  apiBase?: string;
  fetch?: typeof fetch;
  clock?: () => number;
}

export function createLiveDingTalkCardTransport(opts: LiveCardTransportOptions): DingTalkCardTransport {
  const apiBase = (opts.apiBase ?? "https://api.dingtalk.com").replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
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
    async deliverCard(card: any, toUser: string) {
      const token = await getAccessToken();
      const body = {
        cardTemplateId: card.cardTemplateId,
        outTrackId: card.outTrackId,
        callbackType: "STREAM",
        cardData: card.cardData,
        openSpaceId: card.openSpaceId ?? `dtv1.card//IM_GROUP.${toUser}`,
        imGroupOpenSpaceModel: card.imGroupOpenSpaceModel ?? { supportForward: false },
        imGroupOpenDeliverModel: { robotCode: opts.clientId },
        userId: toUser,
      };
      const r = await doFetch(`${apiBase}/v1.0/card/instances/createAndDeliver`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-acs-dingtalk-access-token": token,
        },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        const text = await r.text().catch(() => "");
        throw new Error(`dingtalk createAndDeliver failed (${r.status}): ${text.slice(0, 200)}`);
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
      if (!r.ok) {
        const text = await r.text().catch(() => "");
        throw new Error(`dingtalk updateCard failed (${r.status}): ${text.slice(0, 200)}`);
      }
    },
  };
}

export interface StreamSocket {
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
  reconnectDelayMs?: number;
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

  constructor(private readonly opts: DingTalkStreamClientOptions) {
    this.apiBase = (opts.apiBase ?? "https://api.dingtalk.com").replace(/\/+$/, "");
    this.doFetch = opts.fetch ?? fetch;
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

  async start(): Promise<void> {
    this.stopped = false;
    const { endpoint, ticket } = await this.openConnection();
    const sep = endpoint.includes("?") ? "&" : "?";
    const ws = this.createWs(`${endpoint}${sep}ticket=${encodeURIComponent(ticket)}`);
    this.ws = ws;
    ws.onmessage = (ev) => {
      void this.handleFrame(ev.data).catch((e) => this.log(`[dingtalk-stream] frame error: ${(e as Error).message}`));
    };
    ws.onerror = () => {
      this.log("[dingtalk-stream] websocket error");
    };
    ws.onclose = () => {
      this.ws = null;
      if (!this.stopped && this.reconnectDelayMs > 0) {
        this.reconnectTimer = setTimeout(() => {
          void this.start().catch((e) => this.log(`[dingtalk-stream] reconnect failed: ${(e as Error).message}`));
        }, this.reconnectDelayMs);
      }
    };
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

  private sendAck(messageId: string, data: unknown) {
    if (!this.ws) return;
    this.ws.send(
      JSON.stringify({
        code: 200,
        headers: { contentType: "application/json", messageId },
        message: "OK",
        data: typeof data === "string" ? data : JSON.stringify(data ?? { ok: true }),
      }),
    );
  }

  async handleFrame(raw: unknown): Promise<void> {
    const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? "");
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

    const payload = typeof frame.data === "string" ? JSON.parse(frame.data) : frame.data;
    if (frame.type === "CALLBACK" && topic === "/v1.0/im/bot/messages/get") {
      await this.opts.onBotMessage(payload, frame.headers);
      this.sendAck(messageId, { ok: true });
      return;
    }
    if (frame.type === "CALLBACK" && topic === "/v1.0/card/instances/callback") {
      const res = await this.opts.onCardCallback(payload, frame.headers);
      this.sendAck(messageId, res ?? { ok: true });
      return;
    }
    if (messageId) {
      this.sendAck(messageId, { ok: true });
    }
  }
}
