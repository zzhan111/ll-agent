/** Mock secret vault. Only the Tool Proxy ever holds one; the agent host process has none. */
export class Vault {
  constructor(private secrets: Record<string, string>) {}
  get(name: string): string {
    const v = this.secrets[name];
    if (!v) throw new ToolError("VAULT_MISSING", `secret ${name} not configured`, 500);
    return v;
  }
  values(): string[] {
    return Object.values(this.secrets).filter((v) => v.length >= 8);
  }
  static mock(domain: "tech" | "finance"): Vault {
    return new Vault(
      domain === "tech"
        ? { GIT_TOKEN: "ghp_mock_9f8e7d6c5b4a39281706", SENTRY_TOKEN: "sntrys_mock_1a2b3c4d5e6f7a8b" }
        : {
            ERP_API_KEY: "erp_mock_live_77aa55bb33cc11dd",
            DINGTALK_APP_SECRET: "dt_mock_secret_0a1b2c3d4e5f6a7b",
            DINGTALK_APP_KEY: "dt_mock_key_12345678",
          },
    );
  }
  /**
   * Secrets from the environment. A mock value fills a gap only for keys listed in `mockFallback` (keys whose
   * integration runs in fixture mode); a live integration's missing secret stays missing and `get` fails closed.
   */
  static fromEnv(domain: "tech" | "finance", env: Record<string, string | undefined>, o: { mockFallback?: string[] } = {}): Vault {
    const base = Vault.mock(domain);
    const keys = domain === "tech" ? ["GIT_TOKEN", "SENTRY_TOKEN"] : ["ERP_API_KEY", "DINGTALK_APP_SECRET", "DINGTALK_APP_KEY"];
    const merged: Record<string, string> = {};
    for (const k of keys) {
      if (env[k]) merged[k] = env[k]!;
      else if (o.mockFallback?.includes(k) && base.secrets[k]) merged[k] = base.secrets[k];
    }
    return new Vault(merged);
  }
}

export class ToolError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
    public retryable = false,
    /** Set true when a remote side effect may already have occurred before a 4xx error (do not abandon external_intents). */
    public keepIntent = false,
    /** Set true only for strictly read-only pre-write checks (safe to abandon external_intents even on 5xx/timeout). */
    public preWrite = false,
  ) {
    super(message);
  }
}
