import { serve } from "@hono/node-server";
import { deriveDomainHostToken } from "@ll/durable-kernel";
import { createProxyApp } from "./proxy.js";
import { ProxyDb } from "./world.js";
import type { Domain } from "./tools.js";

const domain = (process.env.PROXY_DOMAIN ?? "tech") as Domain;
if (domain !== "tech" && domain !== "finance") throw new Error("PROXY_DOMAIN must be tech|finance");
const port = Number(process.env.PORT ?? (domain === "tech" ? 4101 : 4102));
const hostToken =
  process.env.PROXY_HOST_TOKEN ??
  (process.env.HOST_TOKEN_MASTER_SECRET
    ? deriveDomainHostToken(process.env.HOST_TOKEN_MASTER_SECRET, domain)
    : `dev-host-token-${domain}`);
const timerUrl = process.env.TIMER_URL ?? "http://127.0.0.1:4110";
const internalToken = process.env.INTERNAL_TOKEN ?? "dev-internal-token";

const db = new ProxyDb(process.env.PROXY_DB ?? `./data/proxy-${domain}.sqlite`);
const app = createProxyApp({
  domain,
  db,
  callers: { [hostToken]: { name: `host-${domain}` } },
  approvalSecret: process.env.APPROVAL_SECRET ?? "dev-approval-secret",
  adminToken: process.env.ADMIN_TOKEN ?? "dev-admin-token",
  timers: {
    async set(t) {
      const r = await fetch(`${timerUrl}/timers`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${internalToken}` },
        body: JSON.stringify(t),
      });
      if (!r.ok) throw new Error(`timer-service ${r.status}`);
      return r.json();
    },
    async cancel(timerId) {
      const r = await fetch(`${timerUrl}/timers/${encodeURIComponent(timerId)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${internalToken}` },
      });
      if (!r.ok && r.status !== 404) throw new Error(`timer-service ${r.status}`);
      return r.json();
    },
  },
});
serve({ fetch: app.fetch, port }, (i) => console.log(`[tool-proxy:${domain}] listening on :${i.port}`));
