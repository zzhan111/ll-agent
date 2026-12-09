# ll-agent Milestone 1 产品定义与内网落地蓝图

> **唯一北极星**：100% 国内内网自托管、零公网入站端口、以钉钉为优先主入口，精准嵌入公司技术开发部与财务部日常工作流的长生命周期双域数字员工底座。

---

## 一、从北极星反推的 4 条产品硬原则

1. **零公网入站端口**
   - 不依赖公网域名、备案、反代或防火墙入站策略。钉钉消息接收与互动卡片审批回调统一走 **DingTalk Stream 客户端出站 WSS**。
2. **数据、代码与密钥不出内网、不出域**
   - **代码仓**：对接公司内网/私有 **Gitee**（Step 3 落地真实 PR/MR 与合并前 head SHA 核验）。
   - **模型出口**：统一走 **内网 OpenAI 兼容网关代理国内云厂商大模型 API**（集中审计、敏感信息脱敏与单任务限流）；`tech` 沙箱容器仅允许访问该纯推理子端点，严禁触达宿主机管理面或任何外部 MCP。
   - **双域物理隔离**：`tech` 域与 `finance` 域在 Docker 网络（`internal: true`）、SQLite 数据卷、HKDF 派生 Host Token 与工具标签（财务域注册期硬禁 `exec/shell/code`）四层完全隔离；`domain-host` 进程零业务密钥。
3. **零重型集群运维**
   - 坚持“一任务一 SQLite（WAL）+ 独立 `timer-service`”，不引入 Temporal / Kafka / K8s，单台内网 Linux 服务器通过 `docker compose` 即可完整拉起、备份与审计归档。
4. **不可绕过的 HITL 审批与自证护栏**
   - 所有外部写入强制落 Outbox → 钉钉互动卡片审批 → `gateway` 签发短效 `ApprovalProof v2`（5 分钟 TTL + 可选 `candidateSha` 绑定）→ `tool-proxy` 独立验签执行，全程写入防篡改 `audit_log` 哈希链，并由 `pnpm check:arch` 与 `pnpm cockpit --strict` 持续守卫。

---

## 二、已确认的现场技术选型（Milestone 1）

| 维度 | 确认选型 | 工程约束 |
|---|---|---|
| **代码仓库（Tech 域）** | **Gitee** | 裸仓镜像 + 预热 Git Worktree；PR 创建及合并前防 TOCTOU head-SHA 校验面向 Gitee OpenAPI |
| **模型出口（LLM Egress）** | **国内云厂商 API 经内网统一网关** | OpenAI 兼容协议；沙箱容器仅能访问纯推理子端点 + 单任务预算限流，禁止接触 MCP |
| **财务首批数据源（Finance 域）** | **零改造内网 CSV/Excel 采购与供应商台账** | 只读挂载共享目录立即跑通对账；ERP HTTP API 留作后续平滑升级适配器 |
| **主交互入口** | **钉钉（Stream 出站优先）** | 锁定 `corpId` + `senderStaffId`，分域配置技术/财务审批白名单 |

---

## 三、Milestone 1 交付范围（裁剪版 GO）

### 本里程碑必须交付
1. **Step 1（本 PR）：安全底座与架构护栏闭环**
   - 合入 `feat/cockpit`（`dependency-cruiser` + 符号扫描 + HTTP 边校验 + 驾驶舱）；
   - **清零 U1–U4**（`docs/invariants.json` `uncovered = 0`）：
     - `T12`（原 U1）：Sentry / 钉钉 / 企微外部入口原始字节流 HMAC 验签 + 时间窗防重放，未配密钥默认 401（fail-closed）；
     - `T13`（原 U2）：Outbox PENDING TTL（默认 24h）与 `ApprovalProof v2`（5min TTL + 可选 `artifactHash`/`candidateSha` 绑定）；
     - `T14`（原 U3）：Console 启动期校验 `VITE_GATEWAY_URL` 白名单并补齐 `@ll/console` 单测；
     - `T15`（原 U4）：HKDF 派生域绑定 Host Token（`llht_<domain>_<hex>`），proxy 显式拒绝跨域调用；
   - 落盘 `docs/PRODUCT_M1.md` 与 `docs/HITL_GATES.md`。
2. **Step 2：钉钉 Stream 真实双向闭环**
   - `apps/gateway` 接入钉钉企业内部应用 Stream 出站 WSS，支持 `fixture | live` 双模；
   - 分域审批人白名单（技术同事不能批财务卡，财务同事不能批技术卡）。
3. **Step 3：Tech 域 `sandbox_run_blueprint` + Gitee Live 适配器**
   - 预热 Gitee Worktree + `--read-only --cap-drop=ALL` 禁外网容器内运行无头编码 CLI；
   - 宿主机 `owned_paths` 物理写围栏 + 2 轮本地检查熔断 + `sandbox_jobs` 崩溃 Re-attach + Gitee PR/head-SHA 校验。
4. **Step 4：Finance 域零改造台账 + 真实钉钉催办与证据链**
   - `fixture | live` 切换，读取内网只读共享目录 CSV/Excel 采购单与供应商表；
   - 钉钉审批发核实/催办消息 + `timer-service` 跨天休眠 + 导出合规对账证据包。
5. **Step 5：内网单机 Ops Pack & 端到端实战验收**
   - 一键 `docker compose` 配置、密钥初始化脚本、SQLite 每日备份脚本与 Console 运维视图。

### 明确推迟到 Milestone 2+
- 企微 WSS、个人微信 iLink、飞书、X 流（先用钉钉跑稳）；
- 多路并发自举开发 `ll-agent` 自身、Playwright 录屏取证、`Kernel.forkAt` 时间旅行滑块；
- 自动化信任爬坡（`BOUNDED_AUTO`）、夜间 Agent 自动提 PR 改 `invariants.json`；
- 财务直连 ERP 写接口与自动过账（Milestone 1 仅做只读台账 + 人工审批闭环）。
