type Env = Record<string, string | undefined>;

export const parseCsvEnv = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
const isPlaceholder = (v: string | undefined) => !v || /^(dev-|change-me)/.test(v);

export interface GatewayEnvConfig {
  dingtalkLive: boolean;
  approvers: { tech: string[]; finance: string[] };
  techConversations: string[];
  financeConversations: string[];
  approvalTargets: { tech?: string; finance?: string };
  consoleCanApprove: boolean;
  cardCorpCheck: "strict" | "when-present";
  /** token -> operator name, from CONSOLE_USERS="alice:<token>,bob:<token>" */
  consoleUsers: Record<string, string>;
  /** Shared dev token; never accepted in live mode. */
  consoleToken: string | undefined;
  consoleOrigins: string[];
  consoleDemo: boolean;
}

/** `name:token,name:token` -> token -> name. Names are [A-Za-z0-9._@-]; tokens at least 24 chars. */
export function parseConsoleUsers(v?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of parseCsvEnv(v)) {
    const i = entry.indexOf(":");
    const name = entry.slice(0, i).trim();
    const token = entry.slice(i + 1).trim();
    if (i <= 0 || !/^[A-Za-z0-9._@-]{1,64}$/.test(name) || token.length < 24)
      throw new Error(`CONSOLE_USERS entry must be <name>:<token of 24+ chars>, got "${entry.slice(0, Math.max(i, 0))}:…"`);
    if (out[token]) throw new Error(`CONSOLE_USERS: duplicate token for ${name}`);
    out[token] = name;
  }
  return out;
}

/**
 * Startup validation. DINGTALK_MODE=live with anything missing is a hard error: no fallback to fixture mode,
 * no empty approver lists (which would mean nobody can approve from IM), no placeholder shared secrets.
 */
export function resolveGatewayEnv(env: Env): GatewayEnvConfig {
  const mode = (env.DINGTALK_MODE ?? "fixture").trim();
  if (mode !== "fixture" && mode !== "live") throw new Error(`DINGTALK_MODE must be fixture|live, got "${mode}"`);
  const dingtalkLive = mode === "live";
  const conf: GatewayEnvConfig = {
    dingtalkLive,
    approvers: { tech: parseCsvEnv(env.TECH_APPROVERS), finance: parseCsvEnv(env.FINANCE_APPROVERS) },
    techConversations: parseCsvEnv(env.DINGTALK_TECH_CONVERSATIONS),
    financeConversations: parseCsvEnv(env.DINGTALK_FINANCE_CONVERSATIONS),
    approvalTargets: {
      tech: env.DINGTALK_TECH_APPROVAL_CONVERSATION?.trim() || undefined,
      finance: env.DINGTALK_FINANCE_APPROVAL_CONVERSATION?.trim() || undefined,
    },
    // Live: the console shares one token and cannot identify a person, so it may approve only when opted in.
    consoleCanApprove: dingtalkLive ? env.CONSOLE_APPROVALS === "enabled" : env.CONSOLE_APPROVALS !== "disabled",
    cardCorpCheck: env.DINGTALK_CARD_CORP_CHECK === "strict" ? "strict" : "when-present",
    consoleUsers: parseConsoleUsers(env.CONSOLE_USERS),
    consoleToken: dingtalkLive ? undefined : env.CONSOLE_TOKEN || "dev-console-token",
    consoleOrigins: parseCsvEnv(env.CONSOLE_ORIGINS),
    consoleDemo: dingtalkLive ? env.CONSOLE_DEMO === "enabled" : env.CONSOLE_DEMO !== "disabled",
  };
  if (!dingtalkLive) return conf;

  const missing: string[] = [];
  for (const n of [
    "DINGTALK_CLIENT_ID",
    "DINGTALK_CLIENT_SECRET",
    "DINGTALK_CORP_ID",
    "DINGTALK_CARD_TEMPLATE_ID",
    "DINGTALK_TECH_APPROVAL_CONVERSATION",
    "DINGTALK_FINANCE_APPROVAL_CONVERSATION",
  ])
    if (!env[n]?.trim()) missing.push(n);
  if (!conf.approvers.tech.length) missing.push("TECH_APPROVERS");
  if (!conf.approvers.finance.length) missing.push("FINANCE_APPROVERS");
  if (!conf.techConversations.length && !conf.financeConversations.length)
    missing.push("DINGTALK_TECH_CONVERSATIONS or DINGTALK_FINANCE_CONVERSATIONS");
  if (!Object.keys(conf.consoleUsers).length) missing.push("CONSOLE_USERS (live has no shared console token)");
  if (!conf.consoleOrigins.length) missing.push("CONSOLE_ORIGINS");
  for (const n of ["INTERNAL_TOKEN", "APPROVAL_SECRET", "ADMIN_TOKEN"])
    if (isPlaceholder(env[n])) missing.push(`${n} (dev/placeholder value)`);
  if (missing.length) throw new Error(`refusing to start gateway: DINGTALK_MODE=live is missing ${missing.join(", ")}`);
  return conf;
}
