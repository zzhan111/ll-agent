#!/usr/bin/env node
// 用 headless chromium（CDP）给 cockpit/index.html 截整页图。
// 用法：node scripts/cockpit/screenshot.mjs <out.png> [light|dark] [width=1600]
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./lib.mjs";

const [out = "/tmp/cockpit/cockpit.png", theme = "light", width = "1600"] = process.argv.slice(2);
const CHROME = process.env.CHROME ?? "/usr/bin/chromium";
const PORT = 9400 + Math.floor(Math.random() * 400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prof = mkdtempSync(join(tmpdir(), "cockpit-shot-"));
const chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", `--remote-debugging-port=${PORT}`, `--user-data-dir=${prof}`, `--window-size=${width},1000`, "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill("SIGKILL"); } catch {} rmSync(prof, { recursive: true, force: true }); };
process.on("exit", cleanup);

let wsUrl;
for (let i = 0; i < 50 && !wsUrl; i++) {
  try { wsUrl = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl; } catch {}
  if (!wsUrl) await sleep(200);
}
if (!wsUrl) throw new Error("chromium 没有启动");
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });

await send("Page.enable");
await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
const url = pathToFileURL(join(ROOT, "cockpit", "index.html")).href + `#${theme}`;
const loaded = new Promise((r) => { const prev = ws.onmessage; ws.onmessage = (m) => { prev(m); if (JSON.parse(m.data).method === "Page.loadEventFired") r(); }; });
await send("Page.navigate", { url });
await loaded;
await sleep(300);
const { result } = await send("Runtime.evaluate", { expression: "JSON.stringify([document.documentElement.scrollWidth, document.documentElement.scrollHeight])", returnByValue: true });
const [, h] = JSON.parse(result.result.value);
await send("Emulation.setDeviceMetricsOverride", { width: Number(width), height: h, deviceScaleFactor: 1, mobile: false });
await sleep(200);
const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: Number(width), height: h, scale: 1 } });
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, Buffer.from(shot.result.data, "base64"));
console.log(`截图已保存：${out}（${width}×${h}，${theme}）`);
process.exit(0);
