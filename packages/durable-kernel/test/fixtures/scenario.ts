import { appendFileSync, existsSync, readFileSync, writeSync } from "node:fs";
import { Kernel, ToolRegistry, type AgentModel, type ModelOutput, type ToolCall } from "../../src/index.js";

export type Step = ToolCall[] | "done" | "sleep";
export interface ScenarioOpts {
  dataDir: string;
  taskId: string;
  script: Step[];
  execLog: string;
  notifyLog?: string;
  crashTool?: string;   // SIGKILL while executing this tool...
  crashTimes?: number;  // ...for its first N executions
  crashNotify?: boolean;
  restartLimit?: number;
}

const count = (file: string, line: string) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l === line).length : 0;
export const execCount = (file: string, tool: string) => count(file, tool);

/**
 * Die like a power cut. Writes a marker first: on Windows process.kill(SIGKILL) is TerminateProcess, so the
 * parent sees an exit code rather than a signal and recognises the crash by the marker.
 */
function crash(): never {
  writeSync(2, "__SIMULATED_SIGKILL__\n");
  process.kill(process.pid, "SIGKILL");
  throw new Error("unreachable");
}

export function build(o: ScenarioOpts, create: boolean, extra: { onModel?: () => void } = {}): Kernel {
  const exec = (name: string) => async (_a: unknown, ctx: any) => {
    appendFileSync(o.execLog, name + "\n");
    appendFileSync(o.execLog + ".idem", `${name} ${ctx.idempotencyKey}\n`);
    if (o.crashTool === name && count(o.execLog, name) <= (o.crashTimes ?? 1)) {
      crash();
    }
    return { tool: name, n: count(o.execLog, name) };
  };
  const registry = ToolRegistry.create([
    { name: "lookup", replay: "safe", risk: "read", execute: exec("lookup") },
    { name: "probe", risk: "read", execute: exec("probe") }, // replay defaults to "unsafe"
    { name: "create_pr", execute: exec("create_pr") },      // risk "write", replay "unsafe"
  ]);
  const model: AgentModel = {
    async next(view): Promise<ModelOutput> {
      extra.onModel?.();
      const i = view.transcript.filter((r) => r.kind === "assistant").length;
      const step = o.script[i] ?? "done";
      if (step === "done") return { content: "ok", finish: "done" };
      if (step === "sleep") return { content: "waiting", finish: "sleep" };
      return { content: `step ${i}`, toolCalls: step };
    },
  };
  const notifier = {
    async push(rec: any) {
      if (o.notifyLog) appendFileSync(o.notifyLog, rec.id + "\n");
      if (o.crashNotify) crash();
      return { cardRef: "card-" + rec.id };
    },
  };
  const opts = { registry, model, notifier, restartLimit: o.restartLimit };
  return create
    ? Kernel.create(o.dataDir, { taskId: o.taskId, domain: "tech", template: "test" }, opts)
    : Kernel.open(o.dataDir, "tech", o.taskId, opts);
}
