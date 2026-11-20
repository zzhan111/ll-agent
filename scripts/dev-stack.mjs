#!/usr/bin/env node
// Starts the whole isolated architecture locally (no Docker): 2 proxies, 2 hosts, timer, gateway (+ console with --console).
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const data = process.env.STACK_DATA ?? join(root, "data");
mkdirSync(data, { recursive: true });
const withConsole = process.argv.includes("--console");

const T = { internal: "dev-internal-token", console: "dev-console-token", approval: "dev-approval-secret", admin: "dev-admin-token" };
const common = { INTERNAL_TOKEN: T.internal };
const svc = (name, dir, env, cmd = ["exec", "tsx", "src/main.ts"]) => ({ name, dir, env: { ...common, ...env }, cmd });

const services = [
  svc("timer", "apps/timer-service", { PORT: 4110, TIMER_DB: join(data, "timer.sqlite"), GATEWAY_URL: "http://127.0.0.1:4000" }),
  // proxies hold the secrets (vault mock, approval secret). hosts never see APPROVAL_SECRET / ADMIN_TOKEN.
  svc("proxy-tech", "apps/tool-proxy", { PROXY_DOMAIN: "tech", PORT: 4101, PROXY_DB: join(data, "proxy-tech.sqlite"), PROXY_HOST_TOKEN: "dev-host-token-tech", APPROVAL_SECRET: T.approval, ADMIN_TOKEN: T.admin, TIMER_URL: "http://127.0.0.1:4110" }),
  svc("proxy-finance", "apps/tool-proxy", { PROXY_DOMAIN: "finance", PORT: 4102, PROXY_DB: join(data, "proxy-finance.sqlite"), PROXY_HOST_TOKEN: "dev-host-token-finance", APPROVAL_SECRET: T.approval, ADMIN_TOKEN: T.admin, TIMER_URL: "http://127.0.0.1:4110" }),
  svc("host-tech", "apps/domain-host", { DOMAIN: "tech", PORT: 4201, DATA_DIR: data, PROXY_URL: "http://127.0.0.1:4101", HOST_TOKEN: "dev-host-token-tech", GATEWAY_URL: "http://127.0.0.1:4000", LLM_MODE: process.env.LLM_MODE ?? "mock", LLM_BASE_URL: process.env.LLM_BASE_URL, LLM_API_KEY: process.env.LLM_API_KEY, LLM_MODEL: process.env.LLM_MODEL }),
  svc("host-finance", "apps/domain-host", { DOMAIN: "finance", PORT: 4202, DATA_DIR: data, PROXY_URL: "http://127.0.0.1:4102", HOST_TOKEN: "dev-host-token-finance", GATEWAY_URL: "http://127.0.0.1:4000", LLM_MODE: process.env.LLM_MODE ?? "mock", LLM_BASE_URL: process.env.LLM_BASE_URL, LLM_API_KEY: process.env.LLM_API_KEY, LLM_MODEL: process.env.LLM_MODEL }),
  svc("gateway", "apps/gateway", {
    PORT: 4000, GATEWAY_DB: join(data, "gateway.sqlite"), CONSOLE_TOKEN: T.console, APPROVAL_SECRET: T.approval, ADMIN_TOKEN: T.admin,
    HOST_TECH_URL: "http://127.0.0.1:4201", HOST_FINANCE_URL: "http://127.0.0.1:4202", TIMER_URL: "http://127.0.0.1:4110",
    PROXY_TECH_URL: "http://127.0.0.1:4101", PROXY_FINANCE_URL: "http://127.0.0.1:4102",
  }),
];
if (withConsole) services.push(svc("console", "apps/console", {}, ["exec", "vite", "--host", "127.0.0.1", "--port", "5173"]));

const colors = [36, 33, 35, 32, 34, 31, 90];
const procs = services.map((s, i) => {
  const env = { ...process.env };
  for (const [k, v] of Object.entries(s.env)) if (v !== undefined) env[k] = String(v);
  const p = spawn("pnpm", s.cmd, { cwd: join(root, s.dir), env, stdio: ["ignore", "pipe", "pipe"] });
  const tag = `\x1b[${colors[i % colors.length]}m${s.name.padEnd(13)}\x1b[0m`;
  for (const stream of [p.stdout, p.stderr])
    stream.on("data", (d) => String(d).split("\n").filter(Boolean).forEach((l) => console.log(`${tag}| ${l}`)));
  p.on("exit", (c) => console.log(`${tag}| exited (${c})`));
  return p;
});
const stop = () => { for (const p of procs) p.kill("SIGTERM"); setTimeout(() => process.exit(0), 500); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
console.log(`stack starting; data in ${data}; gateway http://127.0.0.1:4000${withConsole ? "; console http://127.0.0.1:5173" : ""}`);
