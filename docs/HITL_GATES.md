# 人在循环（HITL）可验证标准与阶段闸门

> **核心原则**：所有确定性检查由机器先跑完（全绿才准送审），人只核验不可伪造的证据包与安全红线；单次人工核验控制在 5 分钟内。

---

## 一、构建期 4 道阶段闸门（M1 → M4）

### 闸门 M1：合流 `feat/cockpit` + 固化架构护栏
- **机器门禁（退出码全部为 0）**：
  - `pnpm check:arch`
  - `pnpm typecheck`
  - `pnpm test`
  - `pnpm cockpit`
- **人工核验（≤ 2 分钟）**：
  - 查看驾驶舱报告，`S1–S5`、`Y1–Y2`、`T1–T11` 全绿，不存在通过删改规则或跳过用例得到的“伪绿”。
- **一票否决红线**：删改、注释或放宽任何 `.dependency-cruiser.cjs` 规则或既有断言。

### 闸门 M2：清零 U1–U4（`docs/invariants.json` `uncovered = 0`）
- **机器门禁（必须包含负向破坏性用例）**：
  1. `T12`（原 U1）：外部入口原始字节流 HMAC 验签 + 时间窗防重放；覆盖缺签名 401、错签名 401、篡改 1 字节 401、未配密钥 401（fail-closed）。
  2. `T13`（原 U2）：`ApprovalProof v2` 过期必拒（403 `APPROVAL_EXPIRED`）、篡改 `candidateSha` 必拒（403 `APPROVAL_INVALID`）、超时 PENDING 卡必拒（410 `OUTBOX_EXPIRED`）。
  3. `T14`（原 U3）：`@ll/console` 启动校验 `VITE_GATEWAY_URL` 白名单，且补齐 vitest 测试断言运行时只请求 `${GATEWAY_URL}/api/*`。
  4. `T15`（原 U4）：HKDF 域绑定 Host Token，`tech` token 打 `finance` proxy 必拒（403 `DOMAIN_TOKEN_MISMATCH` / 401），`domain-host` 启动期拒绝 `HOST_TOKEN_MASTER_SECRET`。
  - 必跑：`pnpm cockpit --strict` 退出码 0（`红 0 · 琥珀 0`）。
- **人工核验（≤ 5 分钟）**：抽读 `T12–T15` 负向测试源码，确认覆盖真实 HTTP 与加密验签链路。
- **一票否决红线**：存在未配密钥默认放行后门，或审批凭证仍可永久重放。

### 闸门 M3：Tech 域沙箱执行器（`sandbox_run_blueprint` + Gitee 隔离）
- **机器门禁（新增红线纳入 `invariants.json`）**：
  1. **零密钥与纯推理代理隔离**：容器内业务/Git/审批环境变量全空；外网不可达；不可达宿主机 MCP 或管理面，仅可访问内网纯 LLM 推理子端点（带单任务限流）。
  2. **宿主机 `owned_paths` 物理写围栏**：沙箱触碰 `.github/**`、`docs/invariants.json`、`Dockerfile*` 或工单白名单外文件时，`proxy-tech` 拒绝产出 `candidateSha`。
  3. **真 `SIGKILL` Re-attach 零双花**：沙箱运行中强杀 `domain-host`，重启恢复后用同一 `Idempotency-Key` 挂靠现存 `sandbox_jobs` 拿结果，容器启动次数严格 = 1。
  4. **出厂本地全绿**：容器内先跑通 `typecheck + check:arch + 受影响单测` 才允许生成 `candidateSha`（最多 2 轮自动修复即熔断）。
- **人工核验（≤ 5 分钟）**：检查沙箱启动参数（`--read-only --cap-drop=ALL`）与越界写拦截日志。
- **一票否决红线**：容器可触达任何外部 MCP 或宿主机凭证目录。

### 闸门 M4：钉钉优先端到端 HITL 实战闭环（Tech + Finance）
- **机器门禁（含防 TOCTOU 校验）**：
  1. 钉钉触发 Tech/Finance 任务 → 进 Outbox `PENDING` + 推真实互动卡 → `SLEEPING`，外部世界零写入。
  2. 驳回纠偏 → 注入记忆规则 → Resume 产出新提案，旧卡作废。
  3. 防空窗篡改：审批通过后、合并 Gitee PR 前若远端 head SHA 变化，合并必须硬失败拦截。
  4. 正常审批通过 → 幂等执行 1 次，`auditIntact === true`。
- **人工核验**：真人通过钉钉分别跑通 **Tech ≥ 3 单 + Finance（CSV/Excel 台账）≥ 2 单**，肉眼核对最终落地 PR/消息与审批卡一致。
- **一票否决红线**：审批前发生外部写入，或最终落地 SHA/收件人与审批卡不一致。

---

## 二、运行期「审批卡 HITL 可验证契约」（30 秒拍板标准）

每张推给人类审批的钉钉互动卡片必须完整包含以下 5 项硬字段，缺任一项禁止批准：

| 字段 | 必须展示的可验证内容 | 防御风险 |
|---|---|---|
| **1. 影响边界** | `domain`、`taskId`、修改文件清单（标注是否全部在 `owned_paths` 内）或收件人/台账单号 | 越界修改 / 误发外部人员 |
| **2. 密码学锚点** | 精确 `candidateSha` / `argsHash` + 审批票据过期时间 `expiresAt` | 审批与执行脱节（TOCTOU） |
| **3. 机器自证摘要** | `check:arch` / `typecheck` / `test` 或对账规则匹配状态（未通过禁发卡） | 半成品或规则未核对推给人 |
| **4. 最小可读变更** | 改动意图（≤ 3 句）+ 关键 diff / 消息正文预览 + 完整详情链接 | 盲审或信息过载 |
| **5. 副作用与回滚** | 动作等级（Draft PR / 合并 / 外发钉钉 / 核销）+ 明确单步回滚方式 | 误批无法快速止损 |

---

## 三、解封 Milestone 2 的数据毕业门槛

连续满足以下 4 项条件后，才启动多渠道 / 录屏 / 时间旅行等 Phase B 能力：
1. 在公司内网用钉钉连续跑通 **Tech ≥ 3 单 + Finance ≥ 2 单**（合计 ≥ 5 单）完整闭环；
2. 安全红线越界次数 **= 0**（零密钥泄露、零越界写、零未审批写入）；
3. 崩溃/重放导致的重复外部副作用 **= 0**；
4. 单次人工审批核验耗时稳定 **≤ 3 分钟**，全部任务 `auditIntact === true`。
