import { serve } from "@hono/node-server";
import { resolveGatewayEnv } from "./config.js";
import { GatewayDb } from "./db.js";
import { createLiveDingTalkCardTransport, DingTalkStreamClient } from "./dingtalk-stream.js";
import { createGatewayRuntime } from "./gateway.js";
import { createInboxWorker } from "./inbox.js";

const env = process.env;
const port = Number(env.PORT ?? 4000);
const conf = resolveGatewayEnv(env);
const dingtalkLive = conf.dingtalkLive;

const db = new GatewayDb(env.GATEWAY_DB ?? "./data/gateway.sqlite");
// Single process: any in-progress idempotency claim was left by a previous run that died mid-request.
const orphaned = db.releaseOrphanedClaims();
if (orphaned) console.log(`[gateway] released ${orphaned} in-progress request claim(s) left by the previous process`);
const runtime = createGatewayRuntime({
  db,
  hosts: {
    tech: { url: env.HOST_TECH_URL ?? "http://127.0.0.1:4201" },
    finance: { url: env.HOST_FINANCE_URL ?? "http://127.0.0.1:4202" },
  },
  internalToken: env.INTERNAL_TOKEN ?? "dev-internal-token",
  consoleToken: conf.consoleToken,
  consoleUsers: conf.consoleUsers,
  consoleOrigins: conf.consoleOrigins,
  consoleDemo: conf.consoleDemo,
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
  dingtalkCardCorpCheck: conf.cardCorpCheck,
  approvers: conf.approvers,
  dingtalkTechConversations: conf.techConversations,
  dingtalkFinanceConversations: conf.financeConversations,
  dingtalkStrictInbound: dingtalkLive,
  approvalTargets: conf.approvalTargets,
  consoleCanApprove: conf.consoleCanApprove,
  consoleApprovers: conf.consoleApprovers,
  giteeAutoApprovePr: conf.giteeAutoApprovePr,
  cardTransport: dingtalkLive
    ? createLiveDingTalkCardTransport({
        clientId: env.DINGTALK_CLIENT_ID!,
        clientSecret: env.DINGTALK_CLIENT_SECRET!,
        apiBase: env.DINGTALK_API_BASE,
        cardTemplateId: env.DINGTALK_CARD_TEMPLATE_ID,
        robotCode: env.DINGTALK_ROBOT_CODE || undefined,
      })
    : undefined,
});

// Stream frames are ACKed as soon as they are stored here; delivery to the hosts happens in the background
// and is retried until it gets a final answer, so a slow agent run neither triggers redelivery nor loses a message.
const inbox = createInboxWorker({
  db,
  handle: (kind, payload, frameId) =>
    kind === "dingtalk.bot" ? runtime.handleDingTalkStreamMessage(payload, frameId) : runtime.handleDingTalkStreamCard(payload, frameId),
});
inbox.start();

let stream: DingTalkStreamClient | null = null;
if (dingtalkLive) {
  stream = new DingTalkStreamClient({
    clientId: env.DINGTALK_CLIENT_ID!,
    clientSecret: env.DINGTALK_CLIENT_SECRET!,
    apiBase: env.DINGTALK_API_BASE,
    // A throw here (e.g. the DB is unwritable) becomes a non-200 ACK, so DingTalk redelivers.
    onBotMessage: (payload, headers) => inbox.accept("dingtalk.bot", payload, headers.messageId || null),
    onCardCallback: (payload, headers) => inbox.accept("dingtalk.card", payload, headers.messageId || null),
    log: (m) => console.log(m),
  });
  // start() keeps retrying with backoff after a failed first connect.
  stream.start().catch((e) => console.error(`[gateway] dingtalk stream start failed, retrying: ${(e as Error).message}`));
}

// Approval cards whose delivery failed are re-pushed at startup and every minute until they reach DingTalk.
let redeliverRound: Promise<unknown> = Promise.resolve();
const redeliver = () =>
  (redeliverRound = runtime
    .redeliverPendingCards()
    .then((r) => r.delivered + r.failed && console.log(`[gateway] card re-push: ${r.delivered} delivered, ${r.failed} still failing`))
    .catch((e) => console.error(`[gateway] card re-push failed: ${(e as Error).message}`)));
void redeliver();
const redeliverTimer = setInterval(redeliver, Number(env.CARD_REDELIVER_MS ?? 60_000));

const server = serve({ fetch: runtime.app.fetch, port }, (i) =>
  console.log(`[gateway] listening on :${i.port} (dingtalk=${dingtalkLive ? "stream-live" : "fixture"})`),
);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    stream?.stop();
    clearInterval(redeliverTimer);
    // Nothing may write after db.close(): stop taking requests and wait for those in flight, for the card
    // re-push round, and for inbox deliveries (each bounded by its own deadline).
    await new Promise<void>((r) => server.close(() => r()));
    await redeliverRound;
    await inbox.stop().catch(() => {});
    db.close();
    process.exit(0);
  });
}
