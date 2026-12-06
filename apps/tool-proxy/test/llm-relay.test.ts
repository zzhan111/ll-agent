// scripts/llm-relay.mjs is the only path from untrusted callers (hosts, sandboxes) to the model and its key.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const RELAY = fileURLToPath(new URL("../../../scripts/llm-relay.mjs", import.meta.url));
const KEY = "sk-relay-test-key";
const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function upstream(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const srv: Server = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  cleanup.push(() => srv.close());
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
}

async function relay(env: Record<string, string>): Promise<{ url: string; child: ChildProcess }> {
  const port = 39000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [RELAY], { env: { ...process.env, PORT: String(port), LLM_API_KEY: KEY, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  cleanup.push(() => child.kill("SIGKILL"));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (d) => String(d).includes("[llm-relay]") && resolve());
    child.on("exit", (c) => reject(new Error(`relay exited ${c}`)));
  });
  return { url: `http://127.0.0.1:${port}`, child };
}

describe("llm-relay", () => {
  it("a caller that aborts mid-body does not take the relay down (R4-B1)", async () => {
    const up = await upstream((_q, s) => s.end("{}"));
    const { url, child } = await relay({ LLM_UPSTREAM: up });
    const { port } = new URL(url);
    await new Promise<void>((resolve) => {
      const sock = connect(Number(port), "127.0.0.1", () => {
        sock.write("POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{\"half\":");
        setTimeout(() => (sock.resetAndDestroy(), resolve()), 100);
      });
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(child.exitCode).toBe(null);
    expect((await fetch(`${url}/v1/chat/completions`, { method: "POST", body: "{}" })).status).toBe(200);
  });

  it("forwards inference calls with its own key, refuses redirects and scrubs the key from error bodies", async () => {
    const up = await upstream((q, s) => {
      if (q.url === "/v1/models") return s.writeHead(302, { location: "http://evil.example/" }).end();
      if (q.url === "/v1/embeddings") return s.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ echoed: q.headers.authorization }));
      s.end(JSON.stringify({ auth: q.headers.authorization }));
    });
    const { url } = await relay({ LLM_UPSTREAM: up });
    expect(await (await fetch(`${url}/v1/chat/completions`, { method: "POST", body: "{}" })).json()).toEqual({ auth: `Bearer ${KEY}` });
    expect((await fetch(`${url}/v1/models`)).status).toBe(502);
    const err = await fetch(`${url}/v1/embeddings`, { method: "POST", body: "{}" });
    expect(err.status).toBe(401);
    expect(await err.text()).not.toContain(KEY);
    expect((await fetch(`${url}/v1/models`, { method: "POST" })).status).toBe(403);
  });

  it.each(["http://gateway:4000/v1", "http://proxy-tech.:4101/v1", "http://169.254.169.254/v1", "http://[::ffff:169.254.169.254]/v1", "file:///etc/v1"])(
    "refuses to start with upstream %s",
    (u) => {
      const r = spawnSync(process.execPath, [RELAY], { env: { ...process.env, PORT: "0", LLM_UPSTREAM: u }, encoding: "utf8", timeout: 10_000 });
      expect(r.status).toBe(1);
    },
  );
});
