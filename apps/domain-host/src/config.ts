/**
 * The agent host must hold NO business-system secrets (git/ERP/DingTalk/vault/approval secret).
 * It only has a caller token for its own Tool Proxy. Refuse to start if the environment leaks any.
 */
export const FORBIDDEN_ENV = [
  "APPROVAL_SECRET", "ADMIN_TOKEN", "GIT_TOKEN", "SENTRY_TOKEN", "ERP_API_KEY", "DINGTALK_APP_SECRET",
  "WECOM_SECRET", "VAULT_TOKEN", "SENTRY_WEBHOOK_SECRET", "DINGTALK_CALLBACK_SECRET", "WECOM_CALLBACK_SECRET",
  "HOST_TOKEN_MASTER_SECRET", "DINGTALK_CLIENT_SECRET", "DINGTALK_APP_KEY", "CONSOLE_TOKEN", "CONSOLE_USERS",
];

export function assertNoBusinessSecrets(env: Record<string, string | undefined>): void {
  const bad = Object.keys(env).filter((k) => env[k] && (FORBIDDEN_ENV.includes(k) || k.startsWith("VAULT_")));
  if (bad.length) throw new Error(`refusing to start: business secrets present in host environment: ${bad.join(", ")}`);
}
