import { serve } from "@hono/node-server";
import { GatewayDb } from "./db.js";
import { createGatewayApp } from "./gateway.js";

const env = process.env;
const port = Number(env.PORT ?? 4000);
const db = new GatewayDb(env.GATEWAY_DB ?? "./data/gateway.sqlite");
const app = createGatewayApp({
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
});
serve({ fetch: app.fetch, port }, (i) => console.log(`[gateway] listening on :${i.port}`));
