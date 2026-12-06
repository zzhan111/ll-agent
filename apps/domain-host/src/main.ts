import { serve } from "@hono/node-server";
import OpenAI from "openai";
import { assertNoBusinessSecrets } from "./config.js";
import { createHost, type Domain } from "./host.js";
import { OpenAiModel } from "./llm/openai.js";

assertNoBusinessSecrets(process.env);
// A real model means a real deployment: refuse the well-known dev/placeholder service tokens.
if ((process.env.LLM_MODE ?? "mock") !== "mock") {
  const weak = ["HOST_TOKEN", "INTERNAL_TOKEN"].filter((k) => !process.env[k] || /^(dev-|change-me)/.test(process.env[k]!));
  if (weak.length) throw new Error(`refusing to start: ${weak.join(", ")} missing or a dev/placeholder value`);
}

const domain = (process.env.DOMAIN ?? "tech") as Domain;
if (domain !== "tech" && domain !== "finance") throw new Error("DOMAIN must be tech|finance");
const env = process.env;
const mode = env.LLM_MODE ?? "mock";

const host = createHost({
  domain,
  dataDir: env.DATA_DIR ?? "./data",
  proxyUrl: env.PROXY_URL ?? (domain === "tech" ? "http://127.0.0.1:4101" : "http://127.0.0.1:4102"),
  hostToken: env.HOST_TOKEN ?? `dev-host-token-${domain}`,
  internalToken: env.INTERNAL_TOKEN ?? "dev-internal-token",
  gatewayUrl: env.GATEWAY_URL ?? "http://127.0.0.1:4000",
  log: (m) => console.error(m),
  modelFor:
    mode === "openai"
      ? (template, registry) => {
          if (!env.LLM_API_KEY) throw new Error("LLM_MODE=openai requires LLM_API_KEY");
          const client = new OpenAI({ apiKey: env.LLM_API_KEY, baseURL: env.LLM_BASE_URL });
          return new OpenAiModel({ client: client as any, model: env.LLM_MODEL ?? "gpt-4o-mini", template, registry });
        }
      : undefined,
});

const port = Number(env.PORT ?? (domain === "tech" ? 4201 : 4202));
serve({ fetch: host.app.fetch, port }, (i) => {
  console.log(`[domain-host:${domain}] listening on :${i.port} (llm=${mode}, data=${env.DATA_DIR ?? "./data"}/${domain})`);
  host.recoverAll().then((ids) => ids.length && console.log(`[domain-host:${domain}] recovered: ${ids.join(", ")}`));
});
