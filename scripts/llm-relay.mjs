#!/usr/bin/env node
// Minimal inference-only relay. Untrusted callers (domain hosts, the sandbox) reach the LLM only through this:
// it forwards the inference endpoints under /v1/ to LLM_UPSTREAM (e.g. http://intranet-llm:3425/v1), swaps in
// its own LLM_API_KEY (callers hold none), and refuses everything else. Responses (incl. SSE) are streamed back.
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 3425);
const key = process.env.LLM_API_KEY ?? "";
const maxBody = Number(process.env.LLM_RELAY_MAX_BODY_BYTES ?? 16 * 1024 * 1024);
const timeoutMs = Number(process.env.LLM_RELAY_TIMEOUT_MS ?? 300_000);
/** path -> the one method it accepts */
const ROUTES = { "/v1/chat/completions": "POST", "/v1/completions": "POST", "/v1/embeddings": "POST", "/v1/models": "GET" };

// No upstream configured (LLM_MODE=mock): stay up and answer 503, so the stack starts without an LLM.
let upstream = null;
if (process.env.LLM_UPSTREAM) {
  upstream = new URL(process.env.LLM_UPSTREAM.replace(/\/+$/, "") + "/");
  if (!/^https?:$/.test(upstream.protocol) || upstream.username || upstream.password || upstream.search || upstream.hash) {
    console.error(`[llm-relay] LLM_UPSTREAM must be a plain http(s) URL without credentials, query or fragment: ${upstream.protocol}//${upstream.host}`);
    process.exit(1);
  }
}

const reply = (res, status, error) => {
  if (!res.headersSent) res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error }));
};

createServer(async (req, res) => {
  const path = (req.url ?? "").split("?")[0];
  const method = ROUTES[path];
  if (!method || req.method !== method) return reply(res, 403, "inference endpoints only");
  if (!upstream) return reply(res, 503, "LLM_UPSTREAM not configured");
  if (Number(req.headers["content-length"] ?? 0) > maxBody) {
    reply(res, 413, "request body too large");
    return req.destroy();
  }
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBody) {
      reply(res, 413, "request body too large");
      return req.destroy();
    }
    chunks.push(c);
  }
  // Client gone (or deadline): stop the upstream generation too.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("timeout")), timeoutMs);
  res.on("close", () => abort.abort(new Error("client closed")));
  try {
    const r = await fetch(new URL(path.slice("/v1/".length), upstream), {
      method,
      headers: { "content-type": req.headers["content-type"] ?? "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: method === "POST" ? Buffer.concat(chunks) : undefined,
      redirect: "manual", // never carry the key, or the request, somewhere else
      signal: abort.signal,
    });
    if (r.status >= 300 && r.status < 400) return reply(res, 502, `upstream answered a redirect (${r.status}); refusing to follow`);
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
    if (r.body) for await (const c of r.body) res.write(c);
    res.end();
  } catch (e) {
    reply(res, 502, `upstream: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
}).listen(port, () => console.log(`[llm-relay] :${port} -> ${upstream?.href ?? "(no upstream)"}`));
