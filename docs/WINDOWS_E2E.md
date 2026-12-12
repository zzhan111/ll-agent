# Windows（Docker Desktop）上起服务与端到端验证

本文分两段：**A. 不接钉钉，用真实 docker 沙箱跑端到端自检**（`scripts/e2e-docker.mjs`，约 10 分钟）；**B. 接入真实钉钉联调**。Linux 上命令相同，只是 `DOCKER_SOCKET_GID` 要填 `stat -c %g /var/run/docker.sock` 的结果。

## 0. 准备

| 软件 | 要求 |
| --- | --- |
| Windows 10 22H2+ / Windows 11 | 开启 WSL2 |
| Docker Desktop 4.30+ | Settings → General 勾选 *Use the WSL 2 based engine*；Resources 至少 4 CPU / 8 GB |
| Git for Windows | 建议 `git config --global core.autocrlf input`，避免脚本被改成 CRLF |
| Node.js 22+ | 只用来跑 `scripts/*.mjs`（生成 `.env`、e2e 自检、备份） |

以下命令都在 **PowerShell** 里、仓库根目录执行。

```powershell
git clone <本仓库地址> C:\src\ll-agent
cd C:\src\ll-agent
pnpm install            # 备份脚本需要；没有 pnpm 可先 npm i -g pnpm@10
node scripts/init-intranet-env.mjs      # 生成 .env（随机密钥，含 CONSOLE_USERS=admin:<token>）
```

## A. 端到端自检（mock 模型 + 真实 docker 沙箱，不接钉钉）

### A1. 准备沙箱要操作的 git 仓库

沙箱从宿主机上的一个 git 仓库拉基线提交，并把结果提交为 `refs/ll-sandbox/<容器名>`。自检时新建一个小仓库即可（正式使用时指向要修复的业务仓库的检出）：

```powershell
mkdir C:\src\sandbox-repo\src, C:\src\sandbox-repo\docs
cd C:\src\sandbox-repo
git init -b main
Set-Content src\a.mjs 'export const a = 1;'
Set-Content docs\invariants.json '{"inv":1}'
git add -A; git -c user.name=e2e -c user.email=e2e@local commit -m init
cd C:\src\ll-agent
```

### A2. 在 `.env` 里补上

```dotenv
SANDBOX_REPO_HOST_DIR=C:/src/sandbox-repo   # 用正斜杠；不能有空格以外的特殊字符
DOCKER_SOCKET_GID=0                          # Docker Desktop 的 docker.sock 属于 root 组
LL_UID=1000
LL_GID=1000
CONSOLE_ORIGINS=http://127.0.0.1:5173
```

说明：
- 沙箱容器**不挂任何宿主路径**，代码通过 `docker cp` 进出，所以不受 Windows 路径、盘符、文件属主影响。只有 `proxy-tech` 挂 `SANDBOX_REPO_HOST_DIR`（`/sandbox-repo`）和 `/var/run/docker.sock`（Docker Desktop 会自动映射到其虚拟机里的 socket）。
- 所有服务以 `LL_UID:LL_GID` 运行；`data-init` 会先建好 `./data/<服务>` 目录。Windows 盘上的挂载目录不区分属主，可以直接读写。
- 沙箱容器以 `SANDBOX_USER`（默认 `1000:1000`）运行，与参考镜像 `docker/sandbox` 一致；换成自己的镜像时两者要对上。

### A3. 启动

> 若刚重启过 Windows，先手动启动 **Docker Desktop**（其默认关闭开机自启 AutoStart），待引擎就绪后再执行下列命令。

```powershell
docker compose -f docker-compose.yml -f docker-compose.sandbox.yml -f docker-compose.e2e.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.sandbox.yml -f docker-compose.e2e.yml ps -a
```

除 `data-init`、`sandbox-image`（构建后正常退出，Exited (0)）外，其余服务都应是 `running`。如果 `proxy-tech` 反复重启，先看日志：

```powershell
docker logs ll-agent-proxy-tech-1     # 容器名前缀是仓库目录名，可用 docker ps 查看
```

常见原因：`.env` 里还有 `dev-*` / `change-me*` 占位密钥（docker 模式会拒绝启动，这是预期行为，重新生成即可）；`SANDBOX_REPO_HOST_DIR` 未设置或不是 git 仓库；docker socket 权限不足（确认 `DOCKER_SOCKET_GID=0`）。

`docker-compose.e2e.yml` 只做两件事：起一个确定性的 `mock-llm` 作为沙箱 relay 的上游，并把 `proxy-tech` 的 4101 端口发布到 `127.0.0.1` 供自检脚本调用。**正式部署不要叠加它。**

### A4. 运行自检

```powershell
node scripts/e2e-docker.mjs --env-file .env
```

脚本会逐项打印 ✓ / ✗，全部通过时退出码为 0。它实际检查：

1. 调 `sandbox_run_blueprint`：真实起沙箱容器 → mock 模型返回改动 → 容器内做语法检查 → 宿主机 `git diff` 得出改动文件 → 生成候选提交，`refs/ll-sandbox/<容器名>` 指向它；沙箱仓库工作区没有被改动；没有残留的沙箱容器。
2. 同一个 Idempotency-Key 重放，拿到同一个结果，不会再跑一次。
3. 让模型改 `docs/invariants.json`（受保护文件）→ 403 `OWNED_PATHS_VIOLATION`，文件未变。
4. `base_ref` 传 `--lock` 这类选项注入 → 400。
5. 模拟 `proxy-tech` 重启且存在运行中孤儿沙箱容器：新任务返回可重试 429 `SANDBOX_BUSY` 且不误删孤儿；孤儿退出后，用同一个 Idempotency-Key 重试直接成功（429 未写入终态缓存）。
6. `ll-sandbox` 是 internal 网络，上面只有 `llm-relay-sandbox`。
7. 推一个审批：卡片上的检查结果来自 proxy 记录，不采信参数里伪造的 `checksSummary`。
8. 控制台前端包里没有任何 token；未登录访问 `/api/overview` 返回 401。

可选的手工检查：

```powershell
# 沙箱网络无法出网，只能到 relay
docker run --rm --network ll-sandbox --entrypoint node ll-agent-sandbox:local -e "fetch('https://example.com').then(r=>console.log(r.status),e=>console.log('BLOCKED',e.cause?.code))"
# 在线备份（栈运行中即可）
node scripts/backup-sqlite.mjs --data ./data
```

打开 http://127.0.0.1:5173 ，用 `.env` 里 `CONSOLE_USERS` 冒号后的 token 登录控制台。

停止：`docker compose -f docker-compose.yml -f docker-compose.sandbox.yml -f docker-compose.e2e.yml down`。

## B. 接入真实钉钉联调

> Gitee live 与 docker 沙箱已在 Windows Docker Desktop 真实仓库跑通；钉钉 live 尚未在真实企业联调，默认 `fixture`。本段是钉钉联调步骤；全部检查通过之前不要接入真实业务群。

去掉 `docker-compose.e2e.yml`，按下表填好 `.env` 后重启：

```powershell
docker compose -f docker-compose.yml -f docker-compose.sandbox.yml up -d --build
```

### B1. 钉钉开放平台上要做的

1. 创建**企业内部应用**，添加**机器人**能力，消息接收模式选 **Stream 模式**（无需公网回调地址）。
2. 事件订阅（Stream）：机器人消息 `/v1.0/im/bot/messages/get`、卡片回调 `/v1.0/card/instances/callback`。
3. 权限：机器人发群消息、互动卡片发送/更新（`Card.Instance.Write`、`Card.Streaming.Write` 等，以开放平台当前名称为准）、通讯录读取（取 staffId）。
4. 在**卡片平台**创建审批卡片模板（回调方式选 Stream，路由 key `ll-gateway-card-callback`）。网关填入的模板变量（`cardParamMap`）为：`title`、`summary`、`domain`、`taskId`、`tool`、`argsPreview`、`status`、`decidedBy`、`decisionNote`、`expiresAt`、`artifactHash`、`checksSummary`、`rollbackHint`、`affectedPaths`，按需引用。两个按钮的 id 分别为 `approve` / `reject`，回调参数带 `action` 与 `outboxId`（`outTrackId` 即 outboxId）；网关也接受只回传按钮 id（`actionIds`）的写法。
5. 把机器人拉进：发起任务的群（技术、财务各一或多个）、接收审批卡片的群。

### B2. `.env` 配置项清单

| 变量 | 必填 | 说明 / 从哪里拿 |
| --- | --- | --- |
| `DINGTALK_MODE` | 是 | 设为 `live` |
| `DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET` | 是 | 应用「凭证与基础信息」里的 Client ID / Client Secret（原 AppKey/AppSecret） |
| `DINGTALK_CORP_ID` | 是 | 开发者后台首页的 CorpId |
| `DINGTALK_ROBOT_CODE` | 否 | 机器人编码；不填默认等于 Client ID |
| `DINGTALK_CARD_TEMPLATE_ID` | 是 | 卡片平台模板 ID |
| `DINGTALK_TECH_CONVERSATIONS` / `DINGTALK_FINANCE_CONVERSATIONS` | 是 | 允许发起任务的群 `openConversationId`，逗号分隔；所在名单决定任务属于哪个域 |
| `DINGTALK_TECH_APPROVAL_CONVERSATION` / `DINGTALK_FINANCE_APPROVAL_CONVERSATION` | 是 | 审批卡片投递的群 `openConversationId` |
| `TECH_APPROVERS` / `FINANCE_APPROVERS` | 是 | 审批人 staffId（userId），逗号分隔；为空时谁都不能审批 |
| `DINGTALK_CARD_CORP_CHECK` | 否 | `when-present`（默认）或 `strict`；先用默认值联调，确认回调里带 corpId 后再改 `strict` |
| `DINGTALK_CALLBACK_SECRET` | 否 | 仅 HTTP 回调方式使用；Stream 模式不需要 |
| `FINANCE_DINGTALK_MODE` + `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET` | 否 | 财务域向供应商发钉钉消息时才需要，只注入 `proxy-finance` |
| `CONSOLE_USERS` | 是 | `姓名:token,...`，token ≥ 24 位；姓名会写入审计 |
| `CONSOLE_ORIGINS` | 是 | 浏览器访问控制台用的地址，如 `http://127.0.0.1:5173` |
| `CONSOLE_APPROVALS` / `CONSOLE_DEMO` | 否 | 默认关闭；`enabled` 打开。开启控制台审批时还要设 `CONSOLE_TECH_APPROVERS` / `CONSOLE_FINANCE_APPROVERS`（操作员名） |
| `CONSOLE_ALLOWED_HOSTS` | 否 | 用域名打开控制台时填该域名 |
| `FINANCE_DINGTALK_ROBOT_CODE` | 否 | 财务外发消息用的机器人编码；不填沿用 `DINGTALK_ROBOT_CODE` |
| `GITEE_MODE=live`、`GITEE_OWNER`、`GITEE_REPO`、`GIT_TOKEN` | 技术域 | Gitee 机器人账号的私人令牌（须为仓库管理员，专用单仓最小授权）。标准部署须完成两项仓库设置：①「管理 → Pull Requests 设置」将**审查人数、测试人数设为 `0`**；② 对主干及发布分支调用 `PUT /branches/<branch>/setting` 设 `{"wildcard":"<branch>","pusher":"none","merger":"admin","mode":"standard"}`（见 INTRANET_DEPLOY.md §3） |
| `GITEE_ALLOWED_BRANCH_PREFIXES` | 否 | `git_create_pr` 允许推送的源分支前缀（逗号分隔，须以 `/` 结尾），默认 `ll/` |
| `SANDBOX_ALLOWED_BASE_BRANCHES` | 否 | 可选沙箱 `base_ref` 白名单（逗号分隔，支持精确分支名与 `prefix/*`，如 `master,main,release/*`）；默认空不限制，多成员仓库建议显式配置 |
| `GITEE_AUTO_APPROVE_PR` | 否 | **备选开关**，默认 `disabled`（标准部署保持关闭，在 Gitee 仓库把审查/测试人数设为 `0`）。仅当必须保留 Gitee 审查/测试计数时可设为 `enabled`；**打开后机器人会在人类同意合并后用管理员权限代过 Gitee 审查与测试**（审批卡会显式提示，且在 merge 前复查 `head.sha`） |
| `GITEE_GIT_URL` / `GITEE_GIT_USERNAME` | 否 | 可选覆盖 git 远程 HTTPS 地址与 Basic 认证用户名（默认 `oauth2`），供沙箱运行前 `git fetch` 与建 PR 前自动 `git push` 使用 |
| `LLM_MODE=openai`、`LLM_UPSTREAM`、`LLM_API_KEY`、`LLM_MODEL` | 是 | 模型网关；`SANDBOX_LLM_UPSTREAM` 可单独给沙箱指定推理端点 |

查 `openConversationId`：在群里 @机器人 发一句话，然后用控制台 token 调 `GET http://127.0.0.1:4000/api/inbox`（`Authorization: Bearer <token>`），被拒绝（403 `CONVERSATION_NOT_ALLOWED`）的那条消息的 `payload` 里有会话 ID；`docker logs <gateway 容器>` 也会打印 `[inbox] ... answered 403`。填进白名单后重启 gateway。查 staffId：钉钉管理后台 → 通讯录 → 成员详情里的 userId。

### B3. 联调检查表

- [ ] `docker logs <gateway 容器>` 显示 Stream 已连接，无反复重连。
- [ ] 白名单外的群 @机器人：不会创建任务（日志里有拒绝记录）。
- [ ] 技术群里 @机器人 描述一个小修复：控制台出现任务；沙箱跑完后审批群收到卡片，卡片上的改动文件与检查结果与控制台「证据」一致。
- [ ] 非审批人点「通过」：卡片不变，审计里记录拒绝。
- [ ] 审批人点「通过」：卡片状态更新为已通过；Gitee 上出现 PR；合并前若有人往 PR 分支推了新提交，应得到 `409 HEAD_SHA_MISMATCH`。
- [ ] 审批人点「拒绝」：任务进入拒绝分支，不会调用 Gitee。
- [ ] 临时停掉 gateway 再启动：期间钉钉里点的按钮在恢复后被处理（`GET /api/inbox` 无积压）。
- [ ] 把 `DINGTALK_CARD_TEMPLATE_ID` 改错：`/internal/approvals` 返回 502，审批行带 `cardError`；改正后重启 gateway，一分钟内卡片自动补发（日志 `card re-push: 1 delivered`）。
- [ ] 控制台用 `CONSOLE_USERS` 中的 token 登录；审计里的 actor 是对应姓名。
- [ ] 财务群：触发一次采购核对，确认结果正确，且 `host-finance` 容器里没有钉钉密钥（`docker exec <host-finance 容器> env`）。

## C. 在 Windows 上原生跑单元测试（可选）

```powershell
pnpm install
pnpm -r test
```

仓库带 `.gitattributes` 固定 LF；如果是在加这个文件之前克隆的，先执行 `git add --renormalize . ; git checkout -- .`。以下用例在 Windows 上会自动跳过，因为它们依赖 POSIX 语义：创建符号链接（需要管理员或开发者模式）、文件名含 `:`、`chmod 0500` 目录权限。模拟崩溃用的 SIGKILL 在 Windows 上是 TerminateProcess，测试通过子进程打印的标记识别；SQLite 临时目录在 Windows 上删不掉（文件仍被占用）时会忽略。沙箱驱动本身只在 Linux 容器里运行，用 A 段的 e2e 验证。

## 常见问题

- **`proxy-tech` 报 permission denied 访问 docker.sock**：Docker Desktop 填 `DOCKER_SOCKET_GID=0`；Linux 填 socket 的实际 gid。
- **构建很慢 / 拉不到镜像**：国内网络需在 Docker Desktop → Docker Engine 配置 `registry-mirrors`。
- **端口被占用**：改 `GATEWAY_BIND`/`CONSOLE_BIND` 只能换网卡，端口在 compose 里固定为 4000 / 5173。
- **`SANDBOX_REPO_HOST_DIR` 指向 WSL 内的仓库**：可以写 `\\wsl$\Ubuntu\home\me\repo`，但更推荐直接用 Windows 盘路径，或在 WSL 里执行全部命令（此时按 Linux 填写）。
- **容器内手工对 Windows 盘挂载的仓库跑 `git` 报 `detected dubious ownership`**：Windows 盘挂载进 Linux 容器后的文件属主与容器内用户（`1000:1000`）不一致，属于正常现象。`proxy-tech` 沙箱驱动调用 `git` 时已自动带 `-c safe.directory=*` 处理；如果需要在容器内手工排障执行 `git`，自行加上 `-c safe.directory=/sandbox-repo`（或 `*`）即可。
