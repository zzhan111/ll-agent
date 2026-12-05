import { serve } from "@hono/node-server";
import { deriveDomainHostToken } from "@ll/durable-kernel";
import { createLiveDingTalkSender } from "./dingtalk-outbound.js";
import { createFileFinanceLedger } from "./finance-ledger.js";
import { createLiveGiteeAdapter } from "./gitee.js";
import { createProxyApp } from "./proxy.js";
import { createDockerSandboxDriver, SandboxRunner } from "./sandbox.js";
import { Vault } from "./vault.js";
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
const vault = Vault.fromEnv(domain, process.env);

const sandbox =
  domain === "tech"
    ? new SandboxRunner({
        db,
        llmProxyUrl: process.env.SANDBOX_LLM_BASE_URL ?? process.env.LLM_BASE_URL ?? "http://127.0.0.1:8080/v1",
        driver:
          process.env.TECH_SANDBOX_MODE === "docker" && process.env.SANDBOX_IMAGE
            ? createDockerSandboxDriver({
                image: process.env.SANDBOX_IMAGE,
                workspaceRoot: process.env.SANDBOX_WORKSPACE_ROOT ?? "/workspace",
                network: process.env.SANDBOX_NETWORK,
              })
            : undefined,
      })
    : undefined;

const gitee =
  domain === "tech" && process.env.GITEE_MODE === "live" && process.env.GITEE_OWNER && process.env.GITEE_REPO
    ? createLiveGiteeAdapter({
        owner: process.env.GITEE_OWNER,
        repo: process.env.GITEE_REPO,
        apiBase: process.env.GITEE_API_BASE,
      })
    : undefined;

const financeLedger =
  domain === "finance" && process.env.FINANCE_DATA_MODE === "live" && process.env.FINANCE_LEDGER_DIR
    ? createFileFinanceLedger(process.env.FINANCE_LEDGER_DIR)
    : undefined;

const dingtalkSender =
  domain === "finance" && process.env.FINANCE_DINGTALK_MODE === "live"
    ? createLiveDingTalkSender({ apiBase: process.env.DINGTALK_API_BASE, robotCode: process.env.DINGTALK_ROBOT_CODE })
    : undefined;

const app = createProxyApp({
  domain,
  db,
  vault,
  callers: { [hostToken]: { name: `host-${domain}` } },
  approvalSecret: process.env.APPROVAL_SECRET ?? "dev-approval-secret",
  adminToken: process.env.ADMIN_TOKEN ?? "dev-admin-token",
  sandbox,
  gitee,
  financeLedger,
  dingtalkSender,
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
