import { serve } from "@hono/node-server";
import { GatewayDb } from "./db.js";
import { createLiveDingTalkCardTransport, DingTalkStreamClient } from "./dingtalk-stream.js";
import { createGatewayRuntime } from "./gateway.js";

const env = process.env;
const port = Number(env.PORT ?? 4000);
const parseCsvEnv = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
const dingtalkLive = env.DINGTALK_MODE === "live" && !!env.DINGTALK_CLIENT_ID && !!env.DINGTALK_CLIENT_SECRET;

const db = new GatewayDb(env.GATEWAY_DB ?? "./data/gateway.sqlite");
const runtime = createGatewayRuntime({
  db,
  hosts: {
    tech: { url: env.HOST_TECH_URL ?? "http://127.0.0.1:4201" },
    finance: { url: env.HOST_FINANCE_URL ?? "http://127.0.0.1:4202" },
  },
  internalToken: env.INTERNAL_TOKEN ?? "dev-internal-token",
  consoleToken: env.CONSOLE_TOKEN ?? "dev-console-token",
  approvalSecret: env.APPROVAL_SECRET ?? "dev-approval-secret",
  timerUrl: env.TIMER_URL ?? "http://127.0.0.1:4110",
  proxyUrls: {
    tech: env.PROXY_TECH_URL ?? "http://127.0.0.1:4101",
    finance: env.PROXY_FINANCE_URL ?? "http://127.0.0.1:4102",
  },
  adminToken: env.ADMIN_TOKEN ?? "dev-admin-token",
  externalSecrets: {
    sentry: env.SENTRY_WEBHOOK_SECRET,
    dingtalk: env.DINGTALK_CALLBACK_SECRET,
    wecom: env.WECOM_CALLBACK_SECRET,
  },
  dingtalkCorpId: env.DINGTALK_CORP_ID,
  approvers: {
    tech: parseCsvEnv(env.TECH_APPROVERS),
    finance: parseCsvEnv(env.FINANCE_APPROVERS),
  },
  dingtalkTechConversations: parseCsvEnv(env.DINGTALK_TECH_CONVERSATIONS),
  cardTransport: dingtalkLive
    ? createLiveDingTalkCardTransport({
        clientId: env.DINGTALK_CLIENT_ID!,
        clientSecret: env.DINGTALK_CLIENT_SECRET!,
        apiBase: env.DINGTALK_API_BASE,
      })
    : undefined,
});

if (dingtalkLive) {
  const stream = new DingTalkStreamClient({
    clientId: env.DINGTALK_CLIENT_ID!,
    clientSecret: env.DINGTALK_CLIENT_SECRET!,
    apiBase: env.DINGTALK_API_BASE,
    onBotMessage: async (payload, headers) => {
      await runtime.handleDingTalkStreamMessage(payload, headers.messageId);
    },
    onCardCallback: async (payload, headers) => {
      const r = await runtime.handleDingTalkStreamCard(payload, headers.messageId);
      return r.body;
    },
    log: (m) => console.log(m),
  });
  stream.start().catch((e) => console.error(`[gateway] dingtalk stream start failed: ${(e as Error).message}`));
}

serve({ fetch: runtime.app.fetch, port }, (i) =>
  console.log(`[gateway] listening on :${i.port} (dingtalk=${dingtalkLive ? "stream-live" : "fixture"})`),
);
