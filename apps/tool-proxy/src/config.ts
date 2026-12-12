import { assertSafeBaseBranchPattern, assertSafeBranchPrefix } from "./sandbox.js";
import type { Domain } from "./tools.js";

type Env = Record<string, string | undefined>;

export interface ProxyEnvConfig {
  domain: Domain;
  giteeLive: boolean;
  giteeAutoApprovePr: boolean;
  giteeAllowedBranchPrefixes: string[];
  sandboxAllowedBaseBranches: string[];
  sandboxDocker: boolean;
  ledgerLive: boolean;
  dingtalkLive: boolean;
  /** Vault keys whose integration is in fixture mode and may use a mock value. */
  mockFallback: string[];
}

const mode = (env: Env, name: string, allowed: string[]): string => {
  const v = (env[name] ?? allowed[0]!).trim();
  if (!allowed.includes(v)) throw new Error(`${name} must be one of ${allowed.join("|")}, got "${v}"`);
  return v;
};

/** Placeholder values from .env.example / compose defaults that must never reach a live deployment. */
export const isPlaceholderSecret = (v: string | undefined) => !v || /^(dev-|change-me)/.test(v);

/**
 * Validates the proxy's environment at startup. A live/docker mode with any required variable missing is a
 * hard error, never a silent fallback to fixtures or mock secrets.
 */
export function resolveProxyEnv(env: Env): ProxyEnvConfig {
  const domain = (env.PROXY_DOMAIN ?? "tech") as Domain;
  if (domain !== "tech" && domain !== "finance") throw new Error("PROXY_DOMAIN must be tech|finance");
  const giteeLive = domain === "tech" && mode(env, "GITEE_MODE", ["fixture", "live"]) === "live";
  const giteeAutoApprovePr =
    domain === "tech" &&
    mode({ GITEE_AUTO_APPROVE_PR: env.GITEE_AUTO_APPROVE_PR?.trim() || "disabled" }, "GITEE_AUTO_APPROVE_PR", ["disabled", "enabled"]) === "enabled";
  const sandboxDocker = domain === "tech" && mode(env, "TECH_SANDBOX_MODE", ["fixture", "docker"]) === "docker";
  const ledgerLive = domain === "finance" && mode(env, "FINANCE_DATA_MODE", ["fixture", "live"]) === "live";
  const dingtalkLive = domain === "finance" && mode(env, "FINANCE_DINGTALK_MODE", ["fixture", "live"]) === "live";

  const missing: string[] = [];
  const need = (on: boolean, ...names: string[]) => {
    if (on) for (const n of names) if (!env[n]?.trim()) missing.push(n);
  };
  need(giteeLive, "GITEE_OWNER", "GITEE_REPO", "GIT_TOKEN");
  need(sandboxDocker, "SANDBOX_IMAGE", "SANDBOX_REPO_ROOT", "SANDBOX_NETWORK", "SANDBOX_LLM_BASE_URL", "SANDBOX_LLM_ALLOWED_HOSTS");
  need(ledgerLive, "FINANCE_LEDGER_DIR");
  need(dingtalkLive, "DINGTALK_APP_KEY", "DINGTALK_APP_SECRET");
  const anyLive = giteeLive || sandboxDocker || ledgerLive || dingtalkLive;
  if (anyLive) {
    for (const n of ["APPROVAL_SECRET", "ADMIN_TOKEN"]) if (isPlaceholderSecret(env[n])) missing.push(`${n} (dev/placeholder value)`);
    if (isPlaceholderSecret(env.PROXY_HOST_TOKEN) && isPlaceholderSecret(env.HOST_TOKEN_MASTER_SECRET))
      missing.push("PROXY_HOST_TOKEN or HOST_TOKEN_MASTER_SECRET (dev/placeholder value)");
    if (domain === "finance" && isPlaceholderSecret(env.INTERNAL_TOKEN)) missing.push("INTERNAL_TOKEN (dev/placeholder value)");
  }
  if (missing.length) throw new Error(`refusing to start tool-proxy:${domain}: live mode is missing ${missing.join(", ")}`);
  if (giteeLive && env.GITEE_GIT_URL?.trim()) {
    const u = new URL(env.GITEE_GIT_URL.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`GITEE_GIT_URL must use http(s): ${u.protocol}`);
    if (u.username || u.password) throw new Error("GITEE_GIT_URL must not embed credentials");
    if (u.search || u.hash) throw new Error("GITEE_GIT_URL must not contain query or fragment");
  }
  const rawPrefixes = env.GITEE_ALLOWED_BRANCH_PREFIXES?.trim();
  const giteeAllowedBranchPrefixes = rawPrefixes
    ? rawPrefixes.split(",").map((s) => s.trim())
    : ["ll/"];
  if (domain === "tech") {
    if (giteeAllowedBranchPrefixes.length === 0) throw new Error("GITEE_ALLOWED_BRANCH_PREFIXES must not be empty");
    for (const p of giteeAllowedBranchPrefixes) {
      try {
        assertSafeBranchPrefix(p);
      } catch (e) {
        throw new Error(`GITEE_ALLOWED_BRANCH_PREFIXES entry invalid: ${(e as Error).message}`);
      }
    }
  }

  const rawBaseBranches = env.SANDBOX_ALLOWED_BASE_BRANCHES?.trim();
  const sandboxAllowedBaseBranches = rawBaseBranches
    ? rawBaseBranches.split(",").map((s) => s.trim())
    : [];
  if (domain === "tech") {
    for (const b of sandboxAllowedBaseBranches) {
      try {
        assertSafeBaseBranchPattern(b);
      } catch (e) {
        throw new Error(`SANDBOX_ALLOWED_BASE_BRANCHES entry invalid: ${(e as Error).message}`);
      }
    }
  }

  const mockFallback =
    domain === "tech"
      ? ["SENTRY_TOKEN", ...(giteeLive ? [] : ["GIT_TOKEN"])]
      : // there is no live ERP integration (write-offs are recorded locally), so its key may stay a mock
        ["ERP_API_KEY", ...(dingtalkLive ? [] : ["DINGTALK_APP_KEY", "DINGTALK_APP_SECRET"])];
  return {
    domain,
    giteeLive,
    giteeAutoApprovePr,
    giteeAllowedBranchPrefixes,
    sandboxAllowedBaseBranches,
    sandboxDocker,
    ledgerLive,
    dingtalkLive,
    mockFallback,
  };
}
