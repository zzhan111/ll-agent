# ll-agent 100% 国内内网自托管部署指南

## 1. 一键生成内网密钥配置
在单台内网 Linux 服务器拉取代码后执行：
```bash
node scripts/init-intranet-env.mjs
```
该脚本自动生成强随机密钥及经 HKDF 域隔离派生的 `HOST_TOKEN_TECH` / `HOST_TOKEN_FINANCE`（写入 `.env`，权限 `600`）。`.env` 已被 `.dockerignore` 与 `.gitignore` 排除；若两者任一未排除 `.env`，脚本拒绝写入，避免密钥被 `COPY . .` 打进镜像。

> **联调状态**：docker 沙箱（Linux 与 Windows Docker Desktop）及 Gitee live（`GITEE_MODE=live`，含候选提交推送、PR 创建/重复回填、审查/测试与合并、防 TOCTOU）均已在真实仓库跑通。钉钉 live（`DINGTALK_MODE=live`、`FINANCE_DINGTALK_MODE=live`）尚未在真实钉钉企业上联调过，默认保持 `fixture`；按 [WINDOWS_E2E.md](./WINDOWS_E2E.md) B 段联调通过之前，不要接入真实业务群。

> **试点边界与延期前提**：当前只适合单机、小范围可信管理员内网试点。控制台的 memory/resume 等非审批写操作尚未按域隔离，也没有短期会话与即时吊销；向多部门操作员开放或跨非 TLS 内网访问之前必须补齐。钉钉 live 接入真实审批群之前，必须把卡片中的宿主核验结果（改动文件、候选提交）与沙箱自报检查结果分别标注，并补齐缺少 candidateSha 时的提醒；目前「proxy 记录」不代表检查由宿主独立执行。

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
   - `DINGTALK_ROBOT_CODE`：发卡片用的机器人编码（不填则用 `DINGTALK_CLIENT_ID`）
   - `DINGTALK_CARD_CORP_CHECK`：`when-present`（默认，回调带 corpId 时必须等于 `DINGTALK_CORP_ID`）或 `strict`（回调必须带 corpId）。卡片回调兼容 `actionIds`、`cardPrivateData.params` / 顶层 `params`、`userId` / `staffId` 等字段写法
   - 卡片投递失败时 `/internal/approvals` 返回 502，失败原因记在审批行的 `cardError`；网关启动时和之后每分钟（`CARD_REDELIVER_MS`）检查未送达、未过期的待审批卡片并重推（每张卡连续失败时按 1、2、4…分钟退避，最长 30 分钟；投递前重新查状态，已决定的卡不会再发），所以修正配置（如模板 ID、审批群）并重启后会自动补发，无需手工唤醒任务
   - Stream 帧先写入网关的持久化 inbox 再 ACK，按 msgId/callbackId 去重（无 callbackId 的卡片回调按卡片+操作人+点击内容去重），后台重试直到得到最终结果；入库失败则回非 200，让钉钉重投。投递按通道并行：同一个群的消息按顺序，卡片回调各自独立，一个群里的长任务不会卡住审批和另一个域。重试 50 次仍失败的进入 `DEAD`。积压和死信见 `GET /api/inbox?status=PENDING` / `?status=DEAD`；排除故障后用 `POST /api/inbox/<id>/retry` 重放死信
4. 控制台登录：浏览器包里不含任何 token。live 模式必须设 `CONSOLE_USERS="张三:<≥24 位 token>,李四:<token>"` 与 `CONSOLE_ORIGINS=http://<控制台地址>:5173`；操作员在登录页输入自己的 token，审计里的 actor 就是冒号前的名字。控制台审批默认关闭；需要时设 `CONSOLE_APPROVALS=enabled`，并用 `CONSOLE_TECH_APPROVERS` / `CONSOLE_FINANCE_APPROVERS` 按域列出可审批的操作员名（必须在 `CONSOLE_USERS` 里），名单外的操作员审批返回 403。演示接口默认关闭（`CONSOLE_DEMO=enabled` 打开）。用域名访问控制台时设 `CONSOLE_ALLOWED_HOSTS=console.intranet`（localhost 与 IP 始终可用）。token 不能是 `dev-*` / `change-me*` 等占位值。目前没有会话过期：撤销某人的权限需从 `CONSOLE_USERS` 删除后重启 gateway。
5. 若同时为财务域开启真实钉钉外发消息：`FINANCE_DINGTALK_MODE=live` 并配置 `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET`（仅注入 `proxy-finance`，`host-finance` 进程永不持有）。

## 3. 技术域：Gitee + 无密钥隔离沙箱 + 内网模型网关
1. 在 `.env` 填入：
   - `GITEE_MODE=live`、`GITEE_OWNER`、`GITEE_REPO`、`GIT_TOKEN`（仅注入 `proxy-tech`）；可选 `GITEE_GIT_URL`（自建/私有 Gitee 克隆地址，默认按 `GITEE_API_BASE` 推导 `https://<host>/<owner>/<repo>.git`）与 `GITEE_GIT_USERNAME`（HTTP Basic 用户名，默认 `oauth2`，与 `GIT_TOKEN` 配对，不要填 `x-access-token`）
   - `LLM_MODE=openai`、`LLM_UPSTREAM=http://<内网模型网关>/v1`、`LLM_API_KEY`、`LLM_MODEL=qwen-max`。host 容器只在内部网络上，只能经 `llm-relay-tech` / `llm-relay-finance` 访问推理接口（`/chat/completions`、`/completions`、`/embeddings`、`/models`），API key 由 relay 注入，host 进程拿不到
2. 候选提交同步、PR 创建与合并门禁：
   - 每次在 `GITEE_MODE=live` + Docker 沙箱模式运行前，`proxy-tech` 先向 Gitee 执行 `git fetch --prune --no-tags --no-recurse-submodules` 更新 `refs/remotes/origin/*`（不改动宿主机工作区）。此模式下 `base_ref` 只接受明确的裸分支名（省略时取本地检出分支名，拒绝 `HEAD`、`>=7` 位纯十六进制 SHA、本地/远端 tag 同名以及 `refs/`/`origin/`/`tags/`/`heads/`/`remotes/` 前缀），并严格解析为 `refs/remotes/origin/<branch>`，防止被远端同名分支劫持 `baseSha`。多成员或生产仓库推荐设置可选白名单 `SANDBOX_ALLOWED_BASE_BRANCHES`（逗号分隔，支持精确分支名与 `prefix/*` 如 `master,main,release/*`；留空不限制），将免审批沙箱检出范围收紧到受信任基线分支。
   - `git_create_pr` 只允许带白名单前缀（默认 `ll/`，可用 `GITEE_ALLOWED_BRANCH_PREFIXES` 配置且禁止空前缀）的分支名，拒绝主干及保护分支（`master`/`main`/`HEAD`/`develop`/`dev`）；推前校验 `candidateSha` 为完整 40/64 位小写 SHA、来自本任务已完成的 `sandbox_jobs` 记录、且沙箱基线分支与目标 `base` 一致，并用 `git merge-tree --write-tree` 模拟合并到目标 `base` 远端最新提交（显式启用重命名与目录重命名检测，拦截合并期间重命名绕过受保护路径），再以非强推方式 `git push --porcelain --no-follow-tags` 到 `refs/heads/<branch>`。令牌通过 `GIT_CONFIG_*` 环境变量注入（屏蔽全局/系统 gitconfig 及 URL 作用域 `credential.<url>.helper`，禁用 `core.askPass` 与 GCM 弹窗），不出现在 URL、命令行参数或错误日志中；仅在确定零写入的推前只读校验失败或 porcelain 目标 ref 明确拒推时释放 `external_intents`，传输中断或推送后建 PR 失败均保留为 `OUTCOME_UNKNOWN`。
   - 若 Gitee 明确返回重复 PR 错误（400/422），proxy 查询打开的 PR 并严格核对同仓库归属（`head.repo`、`head.label`）、`head.ref`、`base.ref`、`state=open`、`head.sha === candidateSha` 及结果唯一后才回填；外部 fork、SHA 不符或非重复类 4xx 一律按原错返回。
   - `git_create_pr` 在新建 PR 成功时如实返回远端 `headSha` 与 `headShaMatches`；当两者不一致时**故意仍成功返回 PR 编号与链接（`headShaMatches: false`）**，避免吞掉已建好的 PR 信息。真正的硬拦截在 `git_merge_pr`：合并前强制向 Gitee 拉取最新 PR 信息，校验 `state=open`、`head.sha === candidateSha`，并在配置了本地沙箱仓库时按 `pr.base.ref` 复用 `git merge-tree` 再次核验合并路径，防止建 PR 到合并窗口期间目标分支重命名或 PR 改向绕过受保护路径。
   - **Gitee 默认审查/测试门禁（HTTP 405）处理**：Gitee 仓库默认要求 1 名审查者 + 1 名测试者，直接调合并会返回 `405: 此 Pull Request 未通过设置的审查`。
     - **标准部署步骤（必做，默认配置）**：人类审批已在钉钉/控制台完成，请在 Gitee 仓库「管理 → Pull Requests 设置」中将「审查人数」与「测试人数」均设为 `0`，保持 `GITEE_AUTO_APPROVE_PR=disabled`（默认关闭）。
     - **备选开关（仅当仓库必须保留 Gitee 审查/测试计数时）**：可显式设置 `GITEE_AUTO_APPROVE_PR=enabled`。**注意：打开后，机器人会在人类同意合并后使用其仓库管理员权限自动代过 Gitee 的审查与测试门禁**（审批卡片摘要也会显式提示此行为）。具体执行顺序为：`GET /pulls/:n` 校验 `state=open` 与 `head.sha === candidateSha` → 按 `assignees_number > 0` / `testers_number > 0` 依次调用 `POST /pulls/:n/review` 与 `POST /pulls/:n/test`（`{"force":false}`）→ **再次 `GET /pulls/:n` 复查 `state=open` 与 `head.sha === candidateSha`** → `PUT /pulls/:n/merge`。
3. **Gitee 仓库必须开启分支保护**（必做）：校验 head SHA 与调用 merge 之间仍有很短的时间窗（TOCTOU）。
   - **不要只设普通保护开关（`protected: true` / `PUT /branches/<branch>/protection`）**：普通保护**不会拦截仓库所有者直接 push**。
   - 请通过 Gitee API 对**所有主干与发布分支**（若默认分支是 `main`，或有 `release/*`、`develop` 等受保护分支，须逐一设置）配置标准保护规则（`mode: "standard"` 必填）：
     ```bash
     curl -X PUT "https://gitee.com/api/v5/repos/<owner>/<repo>/branches/master/setting" \
       -H "Authorization: Bearer <admin-token>" \
       -H "Content-Type: application/json" \
       -d '{"wildcard":"master","pusher":"none","merger":"admin","mode":"standard"}'
     ```
     - `pusher: "none"`：禁止任何人（含仓库所有者与机器人）直接推送保护分支，只能走 PR；
     - `merger: "admin"`：只允许仓库管理员合并 PR；**`GIT_TOKEN` 所属机器人账号必须是该仓库的管理员（admin）**才能执行 `git_merge_pr`。
   - **机器人管理员令牌托管边界**：因 `GIT_TOKEN` 具备仓库管理员权限（理论上可改保护规则），须使用专用机器人账号、仅授予单个目标仓库权限，并只注入 `proxy-tech` 容器，不得与个人账号令牌混用。
   - 同时建议对 PR 源分支（如 `ll/*`）限制只有 `GIT_TOKEN` 所属的机器人账号可推送，避免他人在审批与合并之间往 PR 分支追加提交。
4. 沙箱（docker 模式）：叠加 overlay 启动
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.sandbox.yml up -d --build
   ```
   需在 `.env` 设置 `SANDBOX_REPO_HOST_DIR=<宿主机上的 git 仓库>`（只挂给 `proxy-tech`，沙箱容器本身不挂任何宿主路径）与 `DOCKER_SOCKET_GID`（`stat -c %g /var/run/docker.sock`；Docker Desktop 填 `0`）。工作方式：
   - `proxy-tech` 用 `git archive` + `docker cp` 把基线提交推进容器内的匿名卷，容器 `--read-only`、非 root（`SANDBOX_USER`，默认 `1000:1000`）、限制内存/CPU/进程数，只接入内部网络 `ll-sandbox`，该网络上只有 `llm-relay-sandbox`（只放行推理接口，持有 key）。
   - 跑完后 `docker cp` 取回结果，由宿主机用临时 index 与基线做 `git diff`：越界、改受保护文件（`.git/**`、任意层级的 `Dockerfile`/`.env`、compose、`scripts/cockpit/**` 等）、新增或修改符号链接一律 403。仓库既有且未改动的符号链接保留，包括长路径和中文相对链接。通过的改动提交为 `refs/ll-sandbox/<容器名>`，容器在结果落库后删除。
   - 审批卡片上的「改动文件 / 检查结果」由网关向 `proxy-tech` 的 `GET /v1/_sandbox/:taskId/:sha` 查询，不采信模型传来的参数。
   - `docker/sandbox` 是参考镜像（`SANDBOX_IMAGE`，默认 `ll-agent-sandbox:local`），可换成自己的；约定见 `docker/sandbox/run.mjs` 文件头。
   - 同一时间只跑一个沙箱（`SANDBOX_MAX_CONCURRENT=1`，其余排队）。原因：所有沙箱共用 `ll-sandbox` 网络，而这个网络不能关 ICC（关了沙箱也连不上同网络上的 `llm-relay-sandbox`），并发时一个沙箱就能访问另一个。改成每个沙箱一个独立 internal 网络之前，不要调大这个值。
   - 并发值必须为正整数，非法值拒绝启动。proxy 启动时识别带 `ll.sandbox=1` 的遗留容器，每次任务也重新查询 daemon；活跃遗留容器占满槽位时新任务返回可重试的 429，不会并行启动。daemon 短暂不可用时保留 RUNNING 作业、容器与幂等键指纹，不缓存终态 502；恢复后用同一个幂等键重试可继续挂靠。
   - 从容器取回的 tar 在解包前逐条检查：只允许普通文件、目录和符号链接，FIFO、设备、硬链接、带 `..` 或绝对路径的条目、尺寸字段异常的头一律拒绝（403 / 502），不会落到宿主磁盘。
   - 注意：挂 docker socket 等于让 `proxy-tech` 拥有宿主机 docker 的完全控制权，请只在专用主机上启用。
5. 出站网络：`tech-egress` / `finance-egress` 两个出口网络分别只给各域的 relay / proxy 使用，两域之间互不可达；网关、控制台端口默认只绑 `127.0.0.1`（`GATEWAY_BIND` / `CONSOLE_BIND`）。

## 4. 财务域：零改造 CSV/TSV 台账目录
1. 将采购单台账与供应商表导出为 UTF-8 CSV（或同名 `.tsv`）放到宿主机共享目录（`FINANCE_LEDGER_HOST_DIR`，默认 `./examples/finance-ledger` → 容器 `/ledger:ro`）。金额支持 `1,280.00`、`¥3,600` 等格式，无法解析的金额与重复单号会报错而不是按 0 处理：
   - `purchase_orders.csv`（支持中文表头：`采购单号,供应商,品名,采购金额,运费约定,状态,申请人`）
   - `vendors.csv`（支持中文表头：`供应商,联系人,钉钉ID,电话`）
2. 在 `.env` 设置 `FINANCE_DATA_MODE=live`、`FINANCE_LEDGER_DIR=/ledger` 即可零改造上线。

## 5. 启动、运维与备份
- 启动整套双域隔离栈：`docker compose up -d --build`
- 内网离线镜像迁移：在有构建机执行 `docker compose build && docker save -o ll-agent-images.tar ...`，内网机 `docker load -i ll-agent-images.tar` 即可。
- 所有服务以 `${LL_UID}:${LL_GID}`（默认 `1000:1000`）运行，`data-init` 在启动前创建并 chown 数据目录，因此宿主机上同一用户可直接备份。
- 端到端验证（含真实 docker 沙箱）：见 [WINDOWS_E2E.md](./WINDOWS_E2E.md)，Linux 上命令相同。
- 各服务的 SQLite 数据以目录挂载到宿主机 `${LL_DATA_DIR:-./data}/<服务名>`。在线一致性备份全部 SQLite 文件（含各任务库、网关、定时器与代理账本），需在仓库根目录执行过 `pnpm install`：
  ```bash
  node scripts/backup-sqlite.mjs --data ./data --out ./backups/daily
  ```
  备份目录权限 `700`、文件 `600`；找不到任何库时退出码 2，任一库失败时退出码 3。
- 审批转发持久化首次 requestId 与决定；过期后同一决定的重试不再签发新 ApprovalProof，只查询宿主已持久化的结果。宿主返回 OUTBOX_EXPIRED 时网关同步 EXPIRED 并返回 410。升级前已有 forwarded_request_id、但没有首次决定记录的旧行拒绝自动重试（409 DECISION_MISMATCH），需管理员核对宿主记录后处理，不推测旧决定。
- 沙箱候选提交的引用 `refs/ll-sandbox/*` 目前不会自动回收（只有通过围栏和检查的结果才会写），同时 `git merge-tree --write-tree`（需要 **Git >= 2.38**；官方 `Dockerfile` 内置 Git 2.39+，裸机运行请先升级 Git）每次模拟合并也会在 `.git/objects` 中产生少量悬空树/blob 对象。建议定期在 `SANDBOX_REPO_HOST_DIR` 仓库里手工清理，例如删除 14 天前的引用并用 `git gc --prune=now` 一并回收悬空对象：
  ```bash
  cd <SANDBOX_REPO_HOST_DIR>
  git for-each-ref --format='%(refname) %(committerdate:unix)' refs/ll-sandbox/ \
    | awk -v cut=$(( $(date +%s) - 14*86400 )) '$2 < cut {print "delete " $1}' \
    | git update-ref --stdin
  git gc --prune=now
  ```
  若某个候选提交已建成 PR，PR 分支本身仍保留该提交，删 ref 不影响。
- 沙箱拷出的临时文件在 proxy-tech 容器的 `/tmp/ll-sandbox`，不在 `/data` 下，不会被备份脚本扫到；备份脚本也会跳过名为 `sandbox-scratch` / `ll-sandbox` 的目录，读不了的目录会报告并跳过。
- 合规证据链导出（控制台 API）：`GET /api/tasks/:domain/:taskId/evidence`（带 `Authorization: Bearer <CONSOLE_USERS 中某个操作员的 token>`）。
