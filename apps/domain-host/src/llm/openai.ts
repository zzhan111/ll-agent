import type { AgentModel, ModelOutput, ModelView, ToolRegistry, TranscriptRow } from "@ll/durable-kernel";
import { TEMPLATES, type TemplateId } from "../templates.js";

type Msg =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

const MAX_TOOL_CHARS = 8000;
const clip = (s: string) => (s.length > MAX_TOOL_CHARS ? s.slice(0, MAX_TOOL_CHARS) + "…[truncated]" : s);

export function systemPrompt(template: TemplateId, view: ModelView): string {
  const mem = Object.entries(view.memory);
  const biz = Object.entries(view.business).filter(([k]) => k !== "title");
  return [
    TEMPLATES[template].systemPrompt,
    "",
    "## 团队记忆（人类写给你的规则，最高优先级）",
    mem.length ? mem.map(([k, v]) => `- ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n") : "（暂无）",
    biz.length ? `\n## 当前业务状态\n${biz.map(([k, v]) => `- ${k}: ${JSON.stringify(v)}`).join("\n")}` : "",
  ].join("\n");
}

/**
 * Durable transcript -> OpenAI chat messages.
 * Tool results are hoisted to sit right after the assistant message that issued the call, even if other
 * events (webhooks, memory edits, resumes) were appended in between while the call awaited approval.
 */
export function transcriptToMessages(view: ModelView, template: TemplateId): Msg[] {
  const results = new Map<string, TranscriptRow>();
  for (const r of view.transcript) if ((r.kind === "tool_result" || r.kind === "interrupted") && r.callId) results.set(r.callId, r);

  const out: Msg[] = [{ role: "system", content: systemPrompt(template, view) }];
  for (const r of view.transcript) {
    switch (r.kind) {
      case "user":
        out.push({ role: "user", content: `[事件 ${r.payload.type} 来自 ${r.payload.source}]\n${JSON.stringify(r.payload.payload, null, 2)}` });
        break;
      case "system":
        out.push({ role: "user", content: `[系统] 操作员 ${r.payload.actor ?? ""} 点击了继续（Resume）${r.payload.note ? `：${r.payload.note}` : ""}。请基于最新的团队记忆继续。` });
        break;
      case "memory_note":
        out.push({ role: "user", content: `[记忆更新] ${r.payload.key} = ${typeof r.payload.value === "string" ? r.payload.value : JSON.stringify(r.payload.value)}（${r.payload.actor}）` });
        break;
      case "assistant": {
        const calls = (r.payload.toolCalls ?? []) as { id: string; tool: string; args: unknown }[];
        out.push({
          role: "assistant",
          content: r.payload.content ?? null,
          ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.tool, arguments: JSON.stringify(c.args ?? {}) } })) } : {}),
        });
        for (const c of calls) {
          const res = results.get(c.id);
          out.push({
            role: "tool", tool_call_id: c.id,
            content: clip(res ? JSON.stringify(res.payload) : JSON.stringify({ status: "PENDING_APPROVAL", message: "等待人工审批，尚未执行" })),
          });
        }
        break;
      }
      default: // tool_intent / tool_result / interrupted are emitted via their assistant message
        break;
    }
  }
  return out;
}

export function toolSpecs(registry: ToolRegistry) {
  return registry.list().map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: `${t.description ?? ""}${t.risk === "write" ? "【写操作：需人工审批】" : ""}`.trim(),
      parameters: (t.parameters as any) ?? { type: "object", properties: {} },
    },
  }));
}

/** Minimal slice of the OpenAI client we need (so tests can inject a fake). */
export interface ChatClient {
  chat: { completions: { create(body: any): Promise<{ choices: { message: { content: string | null; tool_calls?: any[] } }[] }> } };
}

export class OpenAiModel implements AgentModel {
  constructor(private o: { client: ChatClient; model: string; template: TemplateId; registry: ToolRegistry }) {}

  async next(view: ModelView): Promise<ModelOutput> {
    const res = await this.o.client.chat.completions.create({
      model: this.o.model,
      messages: transcriptToMessages(view, this.o.template),
      tools: toolSpecs(this.o.registry),
      temperature: 0.2,
    });
    const msg = res.choices[0]?.message;
    if (!msg) throw new Error("LLM returned no choices");
    const calls = (msg.tool_calls ?? []).filter((c: any) => c.type === "function" || c.function);
    if (calls.length) {
      return {
        content: msg.content ?? undefined,
        toolCalls: calls.map((c: any) => {
          let args: unknown;
          try { args = JSON.parse(c.function.arguments || "{}"); } catch { args = { __unparsed_arguments: c.function.arguments }; }
          return { id: c.id, tool: c.function.name, args };
        }),
      };
    }
    const text = (msg.content ?? "").trim();
    if (text.startsWith("[DONE]")) return { content: text.replace(/^\[DONE\]\s*/, ""), finish: "done" };
    return { content: text.replace(/^\[WAIT\]\s*/, ""), finish: "sleep", waitOn: { type: "external" } };
  }
}
