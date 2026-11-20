# ll-agent — 长生命周期 Agent 底座（MVP）

面向中国企业环境的 **Long-Running Agent** 底座：持久化内核 + 技术域/财务域物理隔离 + 钉钉/企微卡片审批（Outbox 硬拦截）+ 外部跨天定时器。
不需要任何 API Key 就能跑通全部流程（内置确定性的 Mock LLM）。

```
                       ┌────────────── console (React) ──────────────┐
   Sentry ─webhook─┐   │  时间轴 │ 审批卡 │ 记忆面板 │ 时间/定时器 │ 审计 │
   钉钉/企微 ──────┤   └───────────────────────┬─────────────────────┘
                   ▼                           ▼
              ┌──────────────── gateway :4000 ────────────────┐   requestId 全局幂等 · 域路由
              │ 签发 approvalProof（只有它和 proxy 持有密钥） │   模拟钉钉/企微卡片
              └───┬──────────────────┬───────────────────┬────┘
        tech 网络 │                  │ finance 网络      │ edge
   ┌──────────────▼───┐        ┌─────▼────────────┐  ┌───▼───────────┐
   │ host-tech :4201  │        │ host-finance:4202│  │ timer :4110   │ 真实倒计时 + 一键快进
   │ data/tech/*.sqlite│       │data/finance/*.sqlite│ │ 到点回调 gateway│
   └───────┬──────────┘        └──────┬───────────┘  └───────────────┘
           │ 无任何业务密钥            │
   ┌───────▼──────────┐        ┌──────▼───────────┐
   │ proxy-tech :4101 │        │proxy-finance:4102│  持有 Vault 密钥 · RBAC · Idempotency-Key 去重
   │ git / logs / repo│        │ ERP / 钉钉 / timer│  写操作必须带 gateway 签的审批证明
   └──────────────────┘        └──────────────────┘
```

## 快速开始

需要 Node 20+（开发于 24）与 pnpm。

```bash
pnpm install

# 方式 A：本机一键起整套（带控制台 http://127.0.0.1:5173）
pnpm dev:stack:ui

# 方式 B：Docker（tech/finance 各自独立网络与数据卷）
cp .env.example .env     # 记得改密钥
docker compose up --build   # 控制台 http://localhost:5173 ，网关 http://localhost:4000
```

不开浏览器也能验收（对运行中的栈走真实 HTTP，把两个剧本完整演一遍并逐步断言）：

```bash
pnpm dev:stack:ui &    # 或 docker compose up
pnpm smoke             # 纯 HTTP：两个剧本 + 逐步断言
pnpm smoke:ui          # 无头 Chromium 真点控制台按钮，再用 API 核对后端状态（需要 chromium，CHROME=/path 可指定）
```

> 两个 smoke 都按任务 id 过滤外部世界的副作用，所以可以在同一个运行中的栈上重复跑。

接真实模型（任意 OpenAI 兼容网关：New API / LiteLLM / DeepSeek / Claude 网关…）：

```bash
LLM_MODE=openai LLM_BASE_URL=https://your-gateway/v1 LLM_API_KEY=sk-... LLM_MODEL=gpt-4o-mini pnpm dev:stack:ui
```

> Mock LLM 是无状态的“剧本引擎”：每次决策只看持久化的 transcript + 记忆，因此同样会经历休眠/唤醒/崩溃恢复；
> 它能识别“单元测试 / 工单号 / N 元以内杂费放行”这类记忆规则，但不代表真实模型的推理质量。

## 演示剧本（控制台里点）

### 1. SRE-Guard（技术域）
1. 左栏点 **触发 Sentry 告警**。Agent 并行调只读工具（`replay: safe`）查日志/代码，生成修复 diff，调用 `git_create_pr`（`replay: unsafe`，写操作）。
2. 它被 **Outbox 拦截**：写入 `PENDING` 记录 → 右栏审批卡出现 → 任务进入 `SLEEPING`（内存里不再有这个 Agent）。外部世界此时**什么都没发生**。
3. 点 **拒绝并纠偏**，写意见，勾选“不自动唤醒”。到 **记忆** 页新增规则（如“修复类 PR 必须补回归单元测试，标题带工单号 SHOP-1234”），点 **Resume**。
4. Agent **不重新查日志**，直接基于新记忆重新生成 diff，再次挂起等审批。点 **同意执行** → 经 Tech Tool Proxy 幂等执行，世界里恰好多一个 PR。

### 2. AP-Reconciler（财务域）
1. 点 **模拟钉钉群转发**（闲鱼回收订单文本，金额比采购单多 320 元）。Agent 提取单号 → 查采购单与供应商 → 拟核实话术 → 外发被拦截，等审批。
2. 同意后消息发出，Agent 向 timer-service 注册 **72 小时未回复催办** 定时器，然后休眠。
3. **时间** 页点 **快进 72 小时** → 定时器秒级唤醒 → 起草催办（对外发送同样需审批）。或者点 **模拟供应商回复**。
4. 供应商回复构成：305 元运费（采购单约定实报实销）+ 15 元包装费。当前没有规则覆盖 15 元杂费，Agent **不会硬推**，而是请求人工裁定。
5. 在记忆页新增“20 元以内杂费直接放行”，点 **Resume** → Agent 自动推进到 `PENDING_BOOKING`，并输出完整证据链；**审计** 页可看哈希链。

## 架构红线 → 在哪里实现、在哪里测

| 红线 | 实现 | 测试 |
|---|---|---|
| 状态与算力剥离：一个 task 一个 SQLite（WAL），等待时释放内存 | `packages/durable-kernel`：`Kernel.open()` 每次从文件重建；host 每个请求 open→handle→close | kernel 崩溃恢复用例；host 测试；**smoke 里 kill -9 host 后重启继续** |
| Effect Sandwich：先落 `INTENT`，再执行，再原子写 `RESULT` | `kernel.ts: startCall/runEffect` | `effect sandwich`（从另一个只读连接在工具执行中偷看到 `INTENT`） |
| `replay: safe` 崩溃后自动重跑（受 `restartLimit`）；`unsafe` 绝不重跑，向模型注入 `INTERRUPTED` | `kernel.ts: recover` | 真 `SIGKILL` 子进程测试（不是 mock） |
| 输入严格幂等（requestId） | 三层：gateway `idem` 表、kernel `inbox_events`、proxy `idem` 表（`Idempotency-Key = taskId:callId`） | 各层均有重复到达用例 |
| 双域物理隔离 | 不同目录/数据卷/网络；host 无业务密钥（`assertNoBusinessSecrets` 启动即拒绝）；finance 注册表禁止 `exec/shell/code` 标签 | `domain-host` 隔离用例、`tool-proxy` 域隔离用例 |
| Outbox 硬拦截 | 写工具（默认 `risk: "write"`，失败即关闭）**不执行**，原子写 `PENDING` → 推卡 → 休眠 | `outbox interceptor` 系列 |
| 审批不可绕过 | gateway 用 `APPROVAL_SECRET` 对 `(domain, task, outbox, tool, args)` 签 HMAC；**只有 proxy 验签**。host 没有密钥，被攻破也无法伪造 | “host 伪造/缺失 proof 到不了外部世界” |

### 值得知道的设计细节
- `risk` 默认 `write`（漏声明的工具也会被拦截），`replay` 默认 `unsafe`；`safe + write` 的组合在注册时直接报错。
- 崩溃发生在“写入 outbox 之后、推送卡片之前”也不会丢审批：未推送的卡片在下次 run 时补推。
- 写工具被批准后执行到一半崩溃：不会自动重跑，outbox 标记 `INTERRUPTED`，模型用只读核查工具（`git_list_prs` / `list_sent_messages`）确认现状。
- 审批期间若又来了别的事件，transcript 里这条工具调用与结果之间会夹着别的消息；OpenAI 适配器会把工具结果“提升”到对应 assistant 消息之后，避免 API 报错。
- `kernel.audit_log` 是哈希链，改任何一行都能被 `verifyAudit()` 发现。

## 控制台开发

`apps/console/dev/fake-gateway.ts`（`pnpm --filter @ll/console fake-gateway`）是一个内存版假网关，带两个剧本的脚本化模拟，用来脱离整套栈调 UI；
接口形状以 `docs/CONTRACT.md` 和真实网关为准（真实网关的 `/api/im-messages` 返回钉钉卡片形状，console 的 `api.ts` 里有归一化）。

## 目录

```
packages/durable-kernel   核心引擎（schema、事务、sandwich、replay、outbox、审批证明）
apps/gateway              接入网关：幂等、路由、钉钉/企微适配、签发审批证明、控制台 API
apps/domain-host          DOMAIN=tech|finance 的 Agent 宿主：工具集、模板、LLM 适配（OpenAI / Mock）
apps/tool-proxy           独立工具代理：Vault、RBAC、幂等账本、审批证明验签、模拟外部系统
apps/timer-service        外部定时器：真实倒计时 + 虚拟时钟快进
apps/console              演示控制台
scripts/                  dev-stack.mjs（一键起栈）、smoke.mjs（真实 HTTP 验收）
docs/CONTRACT.md          服务间接口契约
```

## 开发与测试

```bash
pnpm test         # 全部包
pnpm typecheck
```

kernel 的崩溃测试会 fork 子进程并 `SIGKILL` 自己，所以需要能 `spawn` 的环境（`tsx` 已在依赖里）。

## 已知限制 / 接入真实环境前要做的

- **钉钉/企微回调验签**：网关里预留了位置，MVP 不校验签名；生产必须校验，并把 `internal/*`、`/api/*` 放到内网。
- **真实 IM 推送**：目前卡片写入 `im_outbox` 并在控制台展示；对接真实机器人只需实现“出站发送器”。
- **审批超时/升级**、多审批人会签：未做（schema 里已有 `wait_on` 可承载）。
- 单机 SQLite：一个 task 一个文件，天然易迁移/备份，但没有跨节点调度；同一 task 的并发唤醒由 `epoch` 栅栏保护，host 进程内另有按 task 的串行队列。
- Tool Proxy 的外部系统是模拟的（`fixtures.ts`）；`Vault` 是内存 mock，生产应接 KMS/Vault。
- Mock LLM 只覆盖两个剧本；真实模型路径（`LLM_MODE=openai`）有适配器单测，但没有用真实模型做过端到端回归。
