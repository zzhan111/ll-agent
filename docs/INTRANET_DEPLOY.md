# ll-agent 100% 国内内网自托管部署指南

## 1. 一键生成内网密钥配置
在单台内网 Linux 服务器拉取代码后执行：
```bash
node scripts/init-intranet-env.mjs
```
该脚本自动生成强随机密钥及经 HKDF 域隔离派生的 `HOST_TOKEN_TECH` / `HOST_TOKEN_FINANCE`（写入 `.env`，权限 `600`）。`.env` 已被 `.dockerignore` 与 `.gitignore` 排除；若两者任一未排除 `.env`，脚本拒绝写入，避免密钥被 `COPY . .` 打进镜像。

任何服务在 `live` / `docker` 模式下缺少必填变量、或共享密钥仍是 `dev-*` / `change-me*` 占位值时都会**拒绝启动**，不会静默回落到 fixture 或 mock 密钥。

## 2. 钉钉企业内部应用（Stream 出站模式 · 零公网入站端口）
1. 在钉钉开放平台创建企业内部应用机器人，开启 **Stream 模式**，不需要配置公网回调域名或反向代理。
2. 订阅回调事件：`/v1.0/im/bot/messages/get` 与 `/v1.0/card/instances/callback`。
3. 填写 `.env`：
   - `DINGTALK_MODE=live`
   - `DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET` / `DINGTALK_CORP_ID`
   - `DINGTALK_CARD_TEMPLATE_ID=<开放平台上创建的审批卡片模板 ID>`
   - `DINGTALK_TECH_CONVERSATIONS` / `DINGTALK_FINANCE_CONVERSATIONS`：入站白名单。live 模式下只有名单内的群能发起任务，所在名单决定技术/财务域（`/tech` 前缀路由仅在 fixture 模式有效）
   - `DINGTALK_TECH_APPROVAL_CONVERSATION` / `DINGTALK_FINANCE_APPROVAL_CONVERSATION`：审批卡片投递的群（openConversationId，机器人需在群内）
   - `TECH_APPROVERS=<技术审批人 staffId 逗号列表>`、`FINANCE_APPROVERS=<财务审批人 staffId 逗号列表>`：live 模式必填；名单为空时任何人都不能在钉钉里审批
   - 控制台只有一个共享 token，无法识别具体的人：控制台审批一律记为 `console`，且 live 模式下默认关闭，需要时设 `CONSOLE_APPROVALS=enabled`
   - 卡片投递失败时 `/internal/approvals` 返回 502，内核会在下次唤醒时重推；失败原因记在审批行的 `cardError`
4. 若同时为财务域开启真实钉钉外发消息：`FINANCE_DINGTALK_MODE=live` 并配置 `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET`（仅注入 `proxy-finance`，`host-finance` 进程永不持有）。

## 3. 技术域：Gitee + 无密钥隔离沙箱 + 内网模型网关
1. 在 `.env` 填入：
   - `GITEE_MODE=live`、`GITEE_OWNER`、`GITEE_REPO`、`GIT_TOKEN`（仅注入 `proxy-tech`）
   - `LLM_MODE=openai`、`LLM_BASE_URL=http://<内网模型网关>/v1`、`LLM_API_KEY`、`LLM_MODEL=qwen-max`
   - `SANDBOX_LLM_BASE_URL=http://<内网纯推理子端点>/v1`（禁止指向 `/mcp` 或 `/admin` 控制面）
2. 合并 PR 前 `proxy-tech` 强制向 Gitee 拉取最新 head SHA，若与审批通过时的 `candidateSha` 不一致则以 `409 HEAD_SHA_MISMATCH` 硬拦截。
3. 沙箱 `TECH_SANDBOX_MODE=docker`：需设置 `SANDBOX_IMAGE`、`SANDBOX_REPO_ROOT`（宿主侧 git 仓库）、`SANDBOX_WORKTREE_ROOT`（每个任务一个独立 git worktree，只有它被挂进容器），并让 `proxy-tech` 能调用 docker CLI。改动以宿主机 `git status` 为准，越界、符号链接或篡改 `.git` 一律 403 并丢弃 worktree。默认 compose 镜像未安装 docker CLI，也未挂 docker socket，需要按本机安全策略自行添加。
4. 出站网络：`tech-egress` / `finance-egress` 两个出口网络分别给技术域、财务域使用，两域之间仍互不可达。`LLM_BASE_URL` / `SANDBOX_LLM_BASE_URL` 必须是容器能解析的地址（不能是 `127.0.0.1`），沙箱的推理地址必须以 `/v1` 结尾，且不能指向 gateway / proxy 等控制面服务。

## 4. 财务域：零改造 CSV/TSV 台账目录
1. 将采购单台账与供应商表导出为 UTF-8 CSV（或同名 `.tsv`）放到宿主机共享目录（`FINANCE_LEDGER_HOST_DIR`，默认 `./examples/finance-ledger` → 容器 `/ledger:ro`）。金额支持 `1,280.00`、`¥3,600` 等格式，无法解析的金额与重复单号会报错而不是按 0 处理：
   - `purchase_orders.csv`（支持中文表头：`采购单号,供应商,品名,采购金额,运费约定,状态,申请人`）
   - `vendors.csv`（支持中文表头：`供应商,联系人,钉钉ID,电话`）
2. 在 `.env` 设置 `FINANCE_DATA_MODE=live`、`FINANCE_LEDGER_DIR=/ledger` 即可零改造上线。

## 5. 启动、运维与备份
- 启动整套双域隔离栈：`docker compose up -d --build`
- 内网离线镜像迁移：在有构建机执行 `docker compose build && docker save -o ll-agent-images.tar ...`，内网机 `docker load -i ll-agent-images.tar` 即可。
- 各服务的 SQLite 数据以目录挂载到宿主机 `${LL_DATA_DIR:-./data}/<服务名>`。在线一致性备份全部 SQLite 文件（含各任务库、网关、定时器与代理账本），需在仓库根目录执行过 `pnpm install`：
  ```bash
  node scripts/backup-sqlite.mjs --data ./data --out ./backups/daily
  ```
  备份目录权限 `700`、文件 `600`；找不到任何库时退出码 2，任一库失败时退出码 3。
- 合规证据链导出（控制台 API）：`GET /api/tasks/:domain/:taskId/evidence`（带 `Authorization: Bearer $CONSOLE_TOKEN`）。
