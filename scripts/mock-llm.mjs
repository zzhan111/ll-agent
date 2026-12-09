#!/usr/bin/env node
// Deterministic OpenAI-compatible stand-in for end-to-end tests of the docker sandbox.
// The user prompt picks the edit: contains "PROTECTED" -> rewrites docs/invariants.json (must be refused by the
// host fence); otherwise writes src/sandbox-e2e.mjs.
import { createServer } from "node:http";

createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (req.url !== "/v1/chat/completions" && req.url !== "/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  const prompt = String(body.messages?.at(-1)?.content ?? "");
  const files = prompt.includes("PROTECTED")
    ? [{ path: "docs/invariants.json", content: '{"pwned":true}\n' }]
    : [{ path: "src/sandbox-e2e.mjs", content: `export const fixedBy = "sandbox";\n// ${prompt.slice(0, 60).replace(/\n/g, " ")}\n` }];
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ files }) } }] }));
}).listen(Number(process.env.PORT ?? 3999), () => console.log(`[mock-llm] :${process.env.PORT ?? 3999}`));
