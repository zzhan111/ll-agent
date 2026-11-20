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
        : { ERP_API_KEY: "erp_mock_live_77aa55bb33cc11dd", DINGTALK_APP_SECRET: "dt_mock_secret_0a1b2c3d4e5f6a7b" },
    );
  }
}

export class ToolError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}
