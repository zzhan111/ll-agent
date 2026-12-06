import { serve } from "@hono/node-server";
import { resolveGatewayEnv } from "./config.js";
import { GatewayDb } from "./db.js";
import { createLiveDingTalkCardTransport, DingTalkStreamClient } from "./dingtalk-stream.js";
import { createGatewayRuntime } from "./gateway.js";

const env = process.env;
const port = Number(env.PORT ?? 4000);
const conf = resolveGatewayEnv(env);
const dingtalkLive = conf.dingtalkLive;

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
  dingtalkCorpId: env.DINGTALK_CORP_ID || undefined,
  approvers: conf.approvers,
  dingtalkTechConversations: conf.techConversations,
  dingtalkFinanceConversations: conf.financeConversations,
  dingtalkStrictInbound: dingtalkLive,
  approvalTargets: conf.approvalTargets,
  consoleCanApprove: conf.consoleCanApprove,
  cardTransport: dingtalkLive
    ? createLiveDingTalkCardTransport({
        clientId: env.DINGTALK_CLIENT_ID!,
        clientSecret: env.DINGTALK_CLIENT_SECRET!,
        apiBase: env.DINGTALK_API_BASE,
        cardTemplateId: env.DINGTALK_CARD_TEMPLATE_ID,
      })
    : undefined,
});

let stream: DingTalkStreamClient | null = null;
if (dingtalkLive) {
  stream = new DingTalkStreamClient({
    clientId: env.DINGTALK_CLIENT_ID!,
    clientSecret: env.DINGTALK_CLIENT_SECRET!,
    apiBase: env.DINGTALK_API_BASE,
    onBotMessage: async (payload, headers) => {
      const r = await runtime.handleDingTalkStreamMessage(payload, headers.messageId);
      if (r.status >= 500) throw new Error(`gateway ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
      return r.body;
    },
    onCardCallback: async (payload, headers) => {
      const r = await runtime.handleDingTalkStreamCard(payload, headers.messageId);
      if (r.status >= 500) throw new Error(`gateway ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
      return r.body;
    },
    log: (m) => console.log(m),
  });
  // start() keeps retrying with backoff after a failed first connect.
  stream.start().catch((e) => console.error(`[gateway] dingtalk stream start failed, retrying: ${(e as Error).message}`));
}

const server = serve({ fetch: runtime.app.fetch, port }, (i) =>
  console.log(`[gateway] listening on :${i.port} (dingtalk=${dingtalkLive ? "stream-live" : "fixture"})`),
);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    stream?.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
