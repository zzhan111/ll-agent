import type { EffectState, OutboxStatus, ReplayPolicy, RiskLevel } from "../types";
import { Badge, type Tone } from "./ui";

const EFFECT: Record<EffectState, [Tone, string]> = {
  INTENT: ["blue", "执行中"],
  PENDING_APPROVAL: ["amber", "待审批"],
  DONE: ["green", "已完成"],
  ERROR: ["red", "错误"],
  INTERRUPTED: ["red", "已中断"],
  REJECTED: ["zinc", "已拒绝"],
};

export function EffectBadge({ state }: { state: EffectState }) {
  const [tone, label] = EFFECT[state] ?? ["zinc", state];
  return (
    <Badge tone={tone} title={`effect.state = ${state}`}>
      {label}
    </Badge>
  );
}

const OUTBOX: Record<OutboxStatus, [Tone, string]> = {
  PENDING: ["amber", "PENDING"],
  APPROVED: ["blue", "APPROVED"],
  REJECTED: ["red", "REJECTED"],
  EXECUTING: ["blue", "EXECUTING"],
  EXECUTED: ["green", "EXECUTED"],
  FAILED: ["red", "FAILED"],
  INTERRUPTED: ["red", "INTERRUPTED"],
};

export function OutboxBadge({ status }: { status: OutboxStatus | string }) {
  const [tone, label] = OUTBOX[status as OutboxStatus] ?? ["zinc", status];
  return (
    <Badge tone={tone} title="outbox 状态">
      outbox · {label}
    </Badge>
  );
}

export function ReplayBadge({ replay }: { replay: ReplayPolicy }) {
  return (
    <Badge tone={replay === "safe" ? "teal" : "orange"} title={replay === "safe" ? "崩溃后可自动重放" : "崩溃后禁止自动重放"}>
      replay:{replay}
    </Badge>
  );
}

export function RiskBadge({ risk }: { risk: RiskLevel }) {
  return (
    <Badge tone={risk === "write" ? "amber" : "zinc"} title={risk === "write" ? "写操作：需人工审批" : "只读操作"}>
      {risk === "write" ? "写 · 需审批" : "只读"}
    </Badge>
  );
}
