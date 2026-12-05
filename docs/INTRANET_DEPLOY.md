# ll-agent 100% 国内内网自托管部署指南

## 1. 一键生成内网密钥配置
在单台内网 Linux 服务器拉取代码后执行：
```bash
node scripts/init-intranet-env.mjs
```
该脚本自动生成强随机密钥及经 HKDF 域隔离派生的 `HOST_TOKEN_TECH` / `HOST_TOKEN_FINANCE`（写入 `.env`，权限 `600`）。

## 2. 钉钉企业内部应用（Stream 出站模式 · 零公网入站端口）
1. 在钉钉开放平台创建企业内部应用机器人，开启 **Stream 模式**，不需要配置公网回调域名或反向代理。
2. 订阅回调事件：`/v1.0/im/bot/messages/get` 与 `/v1.0/card/instances/callback`。
3. 填写 `.env`：
   - `DINGTALK_MODE=live`
   - `DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET` / `DINGTALK_CORP_ID`
   - `DINGTALK_TECH_CONVERSATIONS=<研发群 conversationId>`（或群消息以 `/tech` 开头自动路由至技术域）
   - `TECH_APPROVERS=<技术审批人 staffId 逗号列表>`
   - `FINANCE_APPROVERS=<财务审批人 staffId 逗号列表>`
4. 若同时为财务域开启真实钉钉外发消息：`FINANCE_DINGTALK_MODE=live` 并配置 `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET`（仅注入 `proxy-finance`，`host-finance` 进程永不持有）。

## 3. 技术域：Gitee + 无密钥隔离沙箱 + 内网模型网关
1. 在 `.env` 填入：
   - `GITEE_MODE=live`、`GITEE_OWNER`、`GITEE_REPO`、`GIT_TOKEN`（仅注入 `proxy-tech`）
   - `LLM_MODE=openai`、`LLM_BASE_URL=http://<内网模型网关>/v1`、`LLM_API_KEY`、`LLM_MODEL=qwen-max`
   - `SANDBOX_LLM_BASE_URL=http://<内网纯推理子端点>/v1`（禁止指向 `/mcp` 或 `/admin` 控制面）
2. 合并 PR 前 `proxy-tech` 强制向 Gitee 拉取最新 head SHA，若与审批通过时的 `candidateSha` 不一致则以 `409 HEAD_SHA_MISMATCH` 硬拦截。

## 4. 财务域：零改造 CSV/TSV 台账目录
1. 将采购单台账与供应商表导出为 UTF-8 CSV 放到宿主机共享目录（默认映射 `./examples/finance-ledger` → 容器 `/ledger:ro`）：
   - `purchase_orders.csv`（支持中文表头：`采购单号,供应商,品名,采购金额,运费约定,状态,申请人`）
   - `vendors.csv`（支持中文表头：`供应商,联系人,钉钉ID,电话`）
2. 在 `.env` 设置 `FINANCE_DATA_MODE=live`、`FINANCE_LEDGER_DIR=/ledger` 即可零改造上线。

## 5. 启动、运维与备份
- 启动整套双域隔离栈：`docker compose up -d --build`
- 内网离线镜像迁移：在有构建机执行 `docker compose build && docker save -o ll-agent-images.tar ...`，内网机 `docker load -i ll-agent-images.tar` 即可。
- 在线一致性备份全部 SQLite 文件（含各任务库、网关、定时器与代理账本）：
  ```bash
  node scripts/backup-sqlite.mjs --data ./data --out ./backups/daily
  ```
- 合规证据链导出（控制台 API）：`GET /api/tasks/:domain/:taskId/evidence`（带 `Authorization: Bearer $CONSOLE_TOKEN`）。
