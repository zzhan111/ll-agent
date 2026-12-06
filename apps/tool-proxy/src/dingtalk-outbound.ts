import { ToolError } from "./vault.js";

export interface DingTalkOutboundSender {
  send(o: { to: string; text: string; appKey: string; appSecret: string }): Promise<{ messageId?: string }>;
}

export function createLiveDingTalkSender(opts: {
  apiBase?: string;
  robotCode?: string;
  fetch?: typeof fetch;
  clock?: () => number;
  timeoutMs?: number;
} = {}): DingTalkOutboundSender {
  const apiBase = (opts.apiBase ?? "https://api.dingtalk.com").replace(/\/+$/, "");
  const rawFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const doFetch = (url: string, init: RequestInit) => rawFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const now = opts.clock ?? Date.now;
  const tokens = new Map<string, { token: string; expiresAt: number }>();

  async function getToken(appKey: string, appSecret: string): Promise<string> {
    const t = now();
    const cachedToken = tokens.get(appKey);
    if (cachedToken && cachedToken.expiresAt > t + 30_000) return cachedToken.token;
    const r = await doFetch(`${apiBase}/v1.0/oauth2/accessToken`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey, appSecret }),
    });
    const body = (await r.json().catch(() => ({}))) as { accessToken?: string; expireIn?: number };
    if (!r.ok || !body.accessToken) {
      throw new ToolError("DINGTALK_AUTH_ERROR", `dingtalk accessToken failed (${r.status})`, 502);
    }
    tokens.set(appKey, {
      token: body.accessToken,
      expiresAt: t + (typeof body.expireIn === "number" ? body.expireIn * 1000 : 7200_000),
    });
    return body.accessToken;
  }

  return {
    async send({ to, text, appKey, appSecret }) {
      const token = await getToken(appKey, appSecret);
      const r = await doFetch(`${apiBase}/v1.0/robot/oToMessages/batchSend`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-acs-dingtalk-access-token": token,
        },
        body: JSON.stringify({
          robotCode: opts.robotCode ?? appKey,
          userIds: [to],
          msgKey: "sampleText",
          msgParam: JSON.stringify({ content: text }),
        }),
      });
      const data = (await r.json().catch(() => ({}))) as {
        processQueryKey?: string;
        invalidStaffIdList?: string[];
        flowControlledStaffIdList?: string[];
      };
      if (!r.ok) {
        throw new ToolError("DINGTALK_SEND_ERROR", `dingtalk send failed (${r.status})`, 502);
      }
      // batchSend answers 200 even when a recipient is invalid or rate limited.
      const invalid = data.invalidStaffIdList ?? [];
      const throttled = data.flowControlledStaffIdList ?? [];
      if (invalid.length || throttled.length || !data.processQueryKey) {
        throw new ToolError(
          "DINGTALK_SEND_PARTIAL_FAILURE",
          `dingtalk did not deliver (invalid: ${invalid.join(",") || "-"}, rate-limited: ${throttled.join(",") || "-"})`,
          502,
        );
      }
      return { messageId: data.processQueryKey };
    },
  };
}
