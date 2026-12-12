import { serve } from "@hono/node-server";
import { deriveDomainHostToken } from "@ll/durable-kernel";
import { createLiveDingTalkSender } from "./dingtalk-outbound.js";
import { createFileFinanceLedger } from "./finance-ledger.js";
import { createLiveGiteeAdapter } from "./gitee.js";
import { createProxyApp } from "./proxy.js";
import { createDockerSandboxDriver, deriveGiteeGitUrl, SandboxRunner } from "./sandbox.js";
import { Vault } from "./vault.js";
import { resolveProxyEnv } from "./config.js";
import { ProxyDb } from "./world.js";

const env = process.env;
const conf = resolveProxyEnv(env);
const domain = conf.domain;
const port = Number(process.env.PORT ?? (domain === "tech" ? 4101 : 4102));
const hostToken =
  process.env.PROXY_HOST_TOKEN ??
  (process.env.HOST_TOKEN_MASTER_SECRET
    ? deriveDomainHostToken(process.env.HOST_TOKEN_MASTER_SECRET, domain)
    : `dev-host-token-${domain}`);
const timerUrl = process.env.TIMER_URL ?? "http://127.0.0.1:4110";
const internalToken = process.env.INTERNAL_TOKEN ?? "dev-internal-token";

const db = new ProxyDb(process.env.PROXY_DB ?? `./data/proxy-${domain}.sqlite`);
const vault = Vault.fromEnv(domain, env, { mockFallback: conf.mockFallback });

const giteeApiBase = env.GITEE_API_BASE?.trim() || undefined;
const giteeGitUrl = conf.giteeLive
  ? env.GITEE_GIT_URL?.trim() || deriveGiteeGitUrl(env.GITEE_OWNER!, env.GITEE_REPO!, giteeApiBase)
  : undefined;
const giteeGitUsername = env.GITEE_GIT_USERNAME?.trim() || undefined;

const csv = (v?: string) => (v ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);
const sandbox =
  domain === "tech"
    ? new SandboxRunner({
        db,
        llmProxyUrl: env.SANDBOX_LLM_BASE_URL ?? "http://127.0.0.1:3425/v1",
        llmAllowedHosts: csv(env.SANDBOX_LLM_ALLOWED_HOSTS),
        maxConcurrent: env.SANDBOX_MAX_CONCURRENT ? Number(env.SANDBOX_MAX_CONCURRENT) : undefined,
        driver: conf.sandboxDocker
          ? createDockerSandboxDriver({
              image: env.SANDBOX_IMAGE!,
              repoRoot: env.SANDBOX_REPO_ROOT!,
              scratchDir: env.SANDBOX_SCRATCH_DIR || undefined,
              network: env.SANDBOX_NETWORK,
              user: env.SANDBOX_USER || undefined,
              memory: env.SANDBOX_MEMORY || undefined,
              cpus: env.SANDBOX_CPUS || undefined,
              timeoutMs: env.SANDBOX_TIMEOUT_MS ? Number(env.SANDBOX_TIMEOUT_MS) : undefined,
              allowedBaseBranches: conf.sandboxAllowedBaseBranches,
              remoteSync: conf.giteeLive
                ? {
                    remoteUrl: giteeGitUrl!,
                    getToken: () => vault.get("GIT_TOKEN"),
                    username: giteeGitUsername,
                  }
                : undefined,
            })
          : undefined,
      })
    : undefined;

// Discover surviving containers before accepting work; each attempt rechecks their current capacity.
await sandbox?.initialize();

const gitee = conf.giteeLive
  ? createLiveGiteeAdapter({
      owner: env.GITEE_OWNER!,
      repo: env.GITEE_REPO!,
      apiBase: giteeApiBase,
      repoRoot: env.SANDBOX_REPO_ROOT?.trim() || undefined,
      remoteUrl: giteeGitUrl,
      gitUsername: giteeGitUsername,
      autoApprovePr: conf.giteeAutoApprovePr,
      allowedBranchPrefixes: conf.giteeAllowedBranchPrefixes,
    })
  : undefined;

const financeLedger = conf.ledgerLive ? createFileFinanceLedger(env.FINANCE_LEDGER_DIR!) : undefined;

const dingtalkSender = conf.dingtalkLive
  ? createLiveDingTalkSender({ apiBase: env.DINGTALK_API_BASE, robotCode: env.DINGTALK_ROBOT_CODE })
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
  giteeAutoApprovePr: conf.giteeAutoApprovePr,
  gitUsername: giteeGitUsername,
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
