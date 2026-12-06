import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import type { ScenarioOpts } from "./fixtures/scenario.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (e) {
      // Windows: a kernel a test left open still holds its SQLite file (EPERM/EBUSY); the OS temp dir is fine.
      if (process.platform !== "win32") throw e;
    }
  }
});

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
  // A simulated crash is a SIGKILL on POSIX; on Windows it is an exit code, recognised by the fixture's marker.
  const signal = r.signal ?? (r.stderr?.includes("__SIMULATED_SIGKILL__") ? "SIGKILL" : null);
  return { signal, status: r.status, stdout: r.stdout, stderr: r.stderr };
}

export const ev = (requestId: string, type = "webhook", payload: any = {}, source = "test") => ({ requestId, source, type, payload });
