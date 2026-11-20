import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import type { ScenarioOpts } from "./fixtures/scenario.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

export function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "dk-"));
  dirs.push(d);
  return d;
}

export function opts(over: Partial<ScenarioOpts> = {}): ScenarioOpts {
  const d = tmp();
  return { dataDir: join(d, "data"), taskId: "t1", script: [], execLog: join(d, "exec.log"), notifyLog: join(d, "notify.log"), ...over };
}

const root = fileURLToPath(new URL("..", import.meta.url));
export function runChild(o: ScenarioOpts, create: boolean, event?: unknown) {
  const r = spawnSync(process.execPath, ["--import", "tsx", "test/fixtures/child.ts"], {
    cwd: root, encoding: "utf8", env: { ...process.env, CHILD_ARGS: JSON.stringify({ opts: o, create, event }) },
  });
  return { signal: r.signal, status: r.status, stdout: r.stdout, stderr: r.stderr };
}

export const ev = (requestId: string, type = "webhook", payload: any = {}, source = "test") => ({ requestId, source, type, payload });
