#!/usr/bin/env node
// Minimal inference-only relay. Untrusted callers (domain hosts, the sandbox) reach the LLM only through this:
// it forwards POST/GET under /v1/ to LLM_UPSTREAM (e.g. http://intranet-llm:3425/v1), swaps in its own
// LLM_API_KEY (callers hold none), and refuses everything else. Responses (incl. SSE) are streamed back.
import { createServer } from "node:http";

// No upstream configured (LLM_MODE=mock): stay up and answer 503, so the stack starts without an LLM.
const upstream = process.env.LLM_UPSTREAM ? new URL(process.env.LLM_UPSTREAM.replace(/\/+$/, "") + "/") : null;
const port = Number(process.env.PORT ?? 3425);
const key = process.env.LLM_API_KEY ?? "";
const allowed = /^\/v1\/(chat\/completions|completions|embeddings|models)$/;

createServer(async (req, res) => {
  const path = (req.url ?? "").split("?")[0];
  if (!allowed.test(path) || (req.method !== "POST" && req.method !== "GET")) {
    res.writeHead(403, { "content-type": "application/json" }).end('{"error":"inference endpoints only"}');
    return;
  }
  if (!upstream) {
    res.writeHead(503, { "content-type": "application/json" }).end('{"error":"LLM_UPSTREAM not configured"}');
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try {
    const r = await fetch(new URL(path.slice("/v1/".length), upstream), {
      method: req.method,
      headers: { "content-type": req.headers["content-type"] ?? "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
      signal: AbortSignal.timeout(Number(process.env.LLM_RELAY_TIMEOUT_MS ?? 300_000)),
    });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
    if (r.body) for await (const c of r.body) res.write(c);
    res.end();
  } catch (e) {
    res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: `upstream: ${e.message}` }));
  }
}).listen(port, () => console.log(`[llm-relay] :${port} -> ${upstream?.href ?? "(no upstream)"}`));
