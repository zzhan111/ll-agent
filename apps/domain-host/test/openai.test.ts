import { describe, expect, it } from "vitest";
import type { ModelView, TranscriptRow } from "@ll/durable-kernel";
import { buildRegistry, OpenAiModel, toolSpecs, transcriptToMessages, type ChatClient } from "../src/index.js";

let n = 0;
const row = (kind: TranscriptRow["kind"], payload: any, callId: string | null = null): TranscriptRow => ({ seq: ++n, kind, payload, callId, createdAt: 0 });
const view = (transcript: TranscriptRow[], memory: Record<string, unknown> = {}): ModelView => ({
  taskId: "t", domain: "tech", template: "sre-guard", status: "RUNNING", transcript, memory, business: {},
});

describe("transcriptToMessages", () => {
  it("hoists tool results to sit directly after their assistant message, even when other events landed in between", () => {
    const v = view([
      row("user", { source: "webhook", type: "webhook.sentry", payload: { title: "boom" } }),
      row("assistant", { content: "查日志", toolCalls: [{ id: "c1", tool: "fetch_logs", args: { service: "a" } }, { id: "c2", tool: "git_create_pr", args: { title: "t" } }] }),
      row("tool_intent", { tool: "fetch_logs" }, "c1"),
      row("tool_result", { ok: true, result: "logs" }, "c1"),
      row("tool_intent", { tool: "git_create_pr", status: "PENDING_APPROVAL" }, "c2"),
      row("user", { source: "webhook", type: "webhook.sentry", payload: { title: "again" } }), // arrives while c2 awaits approval
      row("memory_note", { key: "rule", value: "加测试", actor: "zhang" }),
      row("tool_result", { ok: false, error: "REJECTED_BY_HUMAN", note: "补测试" }, "c2"),
    ]);
    const m = transcriptToMessages(v, "sre-guard");
    const roles = m.map((x) => x.role);
    expect(roles).toEqual(["system", "user", "assistant", "tool", "tool", "user", "user"]);
    expect((m[3] as any).tool_call_id).toBe("c1");
    expect((m[4] as any).tool_call_id).toBe("c2");
    expect((m[4] as any).content).toContain("REJECTED_BY_HUMAN");
    expect((m[2] as any).tool_calls.map((c: any) => c.id)).toEqual(["c1", "c2"]);
    expect((m[2] as any).tool_calls[0].function.arguments).toBe('{"service":"a"}');
  });

  it("every tool_call id is answered (INTERRUPTED counts; unanswered becomes an explicit PENDING placeholder)", () => {
    const v = view([
      row("assistant", { content: null, toolCalls: [{ id: "a", tool: "probe", args: {} }, { id: "b", tool: "x", args: {} }] }),
      row("interrupted", { status: "INTERRUPTED", message: "核查" }, "a"),
    ]);
    const m = transcriptToMessages(v, "sre-guard");
    const tools = m.filter((x) => x.role === "tool") as any[];
    expect(tools.map((t) => t.tool_call_id)).toEqual(["a", "b"]);
    expect(tools[0].content).toContain("INTERRUPTED");
    expect(tools[1].content).toContain("PENDING_APPROVAL");
  });

  it("memory becomes highest-priority rules in the system prompt", () => {
    const m = transcriptToMessages(view([], { pr_rules: "必须补单元测试" }), "sre-guard");
    expect((m[0] as any).content).toContain("团队记忆");
    expect((m[0] as any).content).toContain("pr_rules: 必须补单元测试");
  });

  it("clips oversized tool output", () => {
    const m = transcriptToMessages(view([
      row("assistant", { content: null, toolCalls: [{ id: "a", tool: "read_file", args: {} }] }),
      row("tool_result", { ok: true, result: "x".repeat(50_000) }, "a"),
    ]), "sre-guard");
    expect((m[2] as any).content.length).toBeLessThan(9000);
    expect((m[2] as any).content).toContain("truncated");
  });
});

describe("toolSpecs", () => {
  it("exposes every tool with schema; write tools are labelled as needing approval", () => {
    const specs = toolSpecs(buildRegistry("tech", { proxyUrl: "x", hostToken: "x" }));
    const pr = specs.find((s) => s.function.name === "git_create_pr")!;
    expect(pr.function.description).toContain("需人工审批");
    expect((pr.function.parameters as any).required).toContain("diff");
    expect(specs.find((s) => s.function.name === "fetch_logs")!.function.description).not.toContain("需人工审批");
  });
});

describe("OpenAiModel", () => {
  const model = (reply: any) => {
    const seen: any[] = [];
    const client: ChatClient = { chat: { completions: { async create(b) { seen.push(b); return { choices: [{ message: reply }] }; } } } };
    return { m: new OpenAiModel({ client, model: "m", template: "sre-guard", registry: buildRegistry("tech", { proxyUrl: "x", hostToken: "x" }) }), seen };
  };
  it("maps tool_calls (keeping the provider's call ids) and sends the tool schemas", async () => {
    const { m, seen } = model({ content: "ok", tool_calls: [{ id: "call_9", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] });
    const out = await m.next(view([row("user", { source: "w", type: "t", payload: {} })]));
    expect(out.toolCalls).toEqual([{ id: "call_9", tool: "read_file", args: { path: "a.ts" } }]);
    expect(seen[0].tools.length).toBeGreaterThan(3);
    expect(seen[0].messages[0].role).toBe("system");
  });
  it("tolerates unparsable tool arguments", async () => {
    const { m } = model({ content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read_file", arguments: "{oops" } }] });
    const out = await m.next(view([]));
    expect(out.toolCalls![0]!.args).toEqual({ __unparsed_arguments: "{oops" });
  });
  it("[DONE] finishes; anything else sleeps waiting for an external event", async () => {
    expect(await model({ content: "[DONE] 已完成" }).m.next(view([]))).toEqual({ content: "已完成", finish: "done" });
    expect(await model({ content: "[WAIT] 等审批" }).m.next(view([]))).toEqual({ content: "等审批", finish: "sleep", waitOn: { type: "external" } });
    expect((await model({ content: "随便说说" }).m.next(view([]))).finish).toBe("sleep");
  });
  it("no choices is an error (task stays RUNNING for a retry rather than silently sleeping)", async () => {
    const client: ChatClient = { chat: { completions: { async create() { return { choices: [] }; } } } };
    const m = new OpenAiModel({ client, model: "m", template: "sre-guard", registry: buildRegistry("tech", { proxyUrl: "x", hostToken: "x" }) });
    await expect(m.next(view([]))).rejects.toThrow(/no choices/);
  });
});
