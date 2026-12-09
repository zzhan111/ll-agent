#!/usr/bin/env node
// Minimal inference-only relay. Untrusted callers (domain hosts, the sandbox) reach the LLM only through this:
// it forwards the inference endpoints under /v1/ to LLM_UPSTREAM (e.g. http://intranet-llm:3425/v1), swaps in
// its own LLM_API_KEY (callers hold none), and refuses everything else. Responses (incl. SSE) are streamed back.
// Callers are untrusted: no request, however malformed or aborted, may take the process down.
import { createServer } from "node:http";
import { isIP } from "node:net";

const port = Number(process.env.PORT ?? 3425);
const key = process.env.LLM_API_KEY ?? "";
const maxBody = Number(process.env.LLM_RELAY_MAX_BODY_BYTES ?? 16 * 1024 * 1024);
const maxConcurrent = Number(process.env.LLM_RELAY_MAX_CONCURRENT ?? 16);
const timeoutMs = Number(process.env.LLM_RELAY_TIMEOUT_MS ?? 300_000);
/** path -> the one method it accepts */
const ROUTES = { "/v1/chat/completions": "POST", "/v1/completions": "POST", "/v1/embeddings": "POST", "/v1/models": "GET" };
/** Compose services of the control plane: the key must never be sent there. */
const CONTROL_PLANE = /^(gateway|proxy-(tech|finance)|timer|host-(tech|finance)|console|llm-relay(-[a-z]+)?)$/;

/** Refuses upstreams that are not plain http(s), point at the control plane, or at link-local/metadata addresses. */
function checkUpstream(raw) {
  const u = new URL(raw.replace(/\/+$/, "") + "/");
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash)
    throw new Error(`LLM_UPSTREAM must be a plain http(s) URL without credentials, query or fragment: ${u.protocol}//${u.host}`);
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (CONTROL_PLANE.test(host.split(".")[0])) throw new Error(`LLM_UPSTREAM points at a control-plane service: ${host}`);
  const ip = host.replace(/^\[|\]$/g, "");
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  const v4 = m ? [parseInt(m[1], 16) >> 8, parseInt(m[1], 16) & 255, parseInt(m[2], 16) >> 8, parseInt(m[2], 16) & 255].join(".") : ip;
  if (isIP(ip) && (/^169\.254\./.test(v4) || /^fe80:/i.test(ip) || v4 === "0.0.0.0" || ip === "::"))
    throw new Error(`LLM_UPSTREAM is a link-local / metadata address: ${host}`);
  return u;
}

// No upstream configured (LLM_MODE=mock): stay up and answer 503, so the stack starts without an LLM.
let upstream = null;
if (process.env.LLM_UPSTREAM) {
  try {
    upstream = checkUpstream(process.env.LLM_UPSTREAM);
  } catch (e) {
    console.error(`[llm-relay] ${e.message}`);
    process.exit(1);
  }
}

/** JSON error if nothing was sent yet; mid-stream there is no valid way to report, so the connection is cut. */
const fail = (res, status, error) => {
  if (res.headersSent) return res.destroy();
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error }));
};
const redact = (text) => (key ? text.split(key).join("[redacted]") : text);

function waitForDrain(res) {
  if (res.destroyed || res.closed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = (error) => {
      res.off("drain", drained);
      res.off("close", drained);
      res.off("error", failed);
      if (error) reject(error);
      else resolve();
    };
    const drained = () => done();
    const failed = (error) => done(error);
    res.once("drain", drained);
    res.once("close", drained);
    res.once("error", failed);
  });
}

let active = 0;

async function handle(req, res) {
  const path = (req.url ?? "").split("?")[0];
  const method = ROUTES[path];
  if (!method || req.method !== method) return fail(res, 403, "inference endpoints only");
  if (!upstream) return fail(res, 503, "LLM_UPSTREAM not configured");
  if (Number(req.headers["content-length"] ?? 0) > maxBody) {
    fail(res, 413, "request body too large");
    return req.destroy();
  }
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBody) {
      fail(res, 413, "request body too large");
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
    if (r.status >= 300 && r.status < 400) {
      await r.body?.cancel().catch(() => {});
      return fail(res, 502, `upstream answered a redirect (${r.status}); refusing to follow`);
    }
    const type = r.headers.get("content-type") ?? "application/json";
    if (r.status >= 400) {
      // Error bodies are small and may echo request headers: buffer (bounded) and scrub the key.
      const text = (await r.text()).slice(0, 64 * 1024);
      res.writeHead(r.status, { "content-type": type });
      return res.end(redact(text));
    }
    res.writeHead(r.status, { "content-type": type });
    if (r.body)
      for await (const c of r.body) {
        if (res.destroyed || res.closed) break;
        if (!res.write(c)) await waitForDrain(res); // slow readers don't pile up memory or listeners
      }
    res.end();
  } finally {
    clearTimeout(timer);
  }
}

createServer((req, res) => {
  if (active >= maxConcurrent) return fail(res, 429, "relay busy");
  active++;
  res.on("close", () => active--);
  handle(req, res).catch((e) => {
    // Aborted uploads, resets and upstream failures end up here; the process keeps serving.
    if (req.aborted || !req.complete || res.destroyed || res.closed) return res.destroy();
    fail(res, 502, `upstream: ${redact(String(e?.message ?? e))}`);
  });
}).listen(port, () => console.log(`[llm-relay] :${port} -> ${upstream?.href ?? "(no upstream)"}`));
