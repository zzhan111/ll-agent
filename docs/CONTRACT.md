# Service contracts (frozen for Phase 3/4)

Ports (dev): gateway 4000 · host-tech 4201 · host-finance 4202 · proxy-tech 4101 · proxy-finance 4102 · timer 4110 · console (vite) 5173.
Tokens (dev defaults): INTERNAL_TOKEN=`dev-internal-token` (service↔service), CONSOLE_TOKEN=`dev-console-token` (console→gateway),
APPROVAL_SECRET=`dev-approval-secret` (gateway + proxies ONLY — never the hosts).
Every service takes an injectable `fetch` so tests can wire them in-process.

## Event types delivered to a task (kernel `InboundEvent`: {requestId, source, type, payload})
| type | source | payload |
|---|---|---|
| `webhook.sentry` | webhook | `{event_id,title,service,level,culprit,message}` |
| `im.message` | dingtalk\|wecom | `{sender,text,conversationId,msgId}` |
| `outbox.decision` | dingtalk\|wecom\|console | `{outboxId,decision:"APPROVED"\|"REJECTED",actor,note?,resume?:boolean,proof}` (**proof present iff APPROVED**, minted by gateway) |
| `memory.set` | console | `{key,value,actor,ns?:"memory"\|"business"}` (does not wake the task) |
| `console.resume` | console | `{actor,note?}` |
| `timer.fired` | timer | `{timerId,scheduledFor,firedAt,payload}` |
| `vendor.reply` | console\|dingtalk | `{from,text}` |

## Domain host (internal, `Authorization: Bearer $INTERNAL_TOKEN`)
- `GET /health`
- `GET /tasks` → `{tasks:[{taskId,domain,template,title,status,waitOn,pendingApprovals,epoch,restartCount,updatedAt,createdAt}]}`
- `GET /tasks/:taskId` → `Kernel.snapshot()` JSON: `{meta,task,transcript[],effects[],outbox[],memory{},business{},memoryHistory[],timers[],audit[],auditIntact}` (404 if missing)
- `POST /tasks/:taskId/events` body `{requestId,source,type,payload,create?:{template:"sre-guard"|"ap-reconciler",title?}}`
  → creates the task if `create` given and it doesn't exist, delivers the event, runs the agent until it sleeps/finishes.
  → `200 {ok,duplicate,error?,status,waitOn}`; `404` if missing and no `create`; `409`-free (kernel dedupes on requestId).
- host → gateway: `POST {gateway}/internal/approvals` body `{domain,taskId,outbox:<OutboxRow>}` → `{ok,cardRef}`.

## Gateway
Auth: external IM/webhook endpoints verify raw-body HMAC signatures (`SENTRY_WEBHOOK_SECRET`, `DINGTALK_CALLBACK_SECRET`, `WECOM_CALLBACK_SECRET`) with timestamp skew protection and fail closed (`401`) when unconfigured; `/internal/*` needs `INTERNAL_TOKEN`; `/api/*` needs `Authorization: Bearer $CONSOLE_TOKEN` (CORS enabled for the console; console validates `VITE_GATEWAY_URL` against `VITE_ALLOWED_GATEWAY_ORIGINS`).
Host tokens: `PROXY_HOST_TOKEN` may be configured per proxy or derived via `deriveDomainHostToken(HOST_TOKEN_MASTER_SECRET, domain)` (`llht_<domain>_<hex>`); cross-domain host tokens are rejected (`403 DOMAIN_TOKEN_MISMATCH` / `401`). `HOST_TOKEN_MASTER_SECRET` and webhook secrets are forbidden on `domain-host`.
Idempotency: every inbound request has a `requestId` (header `x-request-id`, else body field, else adapter-native id e.g. DingTalk `msgId`, Sentry `event_id`).
Same requestId again ⇒ stored response returned verbatim with `duplicate:true`; the agent is NOT re-triggered. Missing requestId ⇒ 400.

External:
- `POST /webhooks/sentry` → creates a tech task `sre-<hash(requestId)>` (template `sre-guard`) and delivers `webhook.sentry`.
- `POST /im/dingtalk/message` (DingTalk robot callback shape: `{msgId,conversationId,senderNick,senderStaffId,msgtype:"text",text:{content}}`) and
  `POST /im/wecom/message` (`{MsgId,FromUserName,Content,MsgType:"text"}`) → creates a finance task `ap-<hash>` (template `ap-reconciler`) and delivers `im.message`.
- `POST /im/dingtalk/card-callback` (`{outTrackId:<outboxId>,userId,content:"{\"cardPrivateData\":{\"params\":{\"action\":\"approve\"|\"reject\",\"note\":\"…\",\"resume\":false}}}"}`; requestId = header or `callbackId`) and
  `POST /im/wecom/card-callback` (`{EventKey:"approve:<outboxId>"|"reject:<outboxId>",FromUserName,TaskId:<requestId>}`) → decision flow below.

Decision flow (shared): look up the approval row by outboxId → reject expired `PENDING` rows (`410 OUTBOX_EXPIRED`) → forward `outbox.decision` to the right host. For APPROVED mint
short-lived `proof = approvalProof(APPROVAL_SECRET,{domain,taskId,outboxId,tool,args,artifactHash?},{now,ttlMs})` (`v2.<expiresAt>.<hmac>`, default 5 min TTL) using the tool/args stored when the card was pushed.
REJECTED carries `note` and optional `resume:false`. Update the approval row from the host's response.

Internal:
- `POST /internal/approvals` (from hosts) → store approval row (PENDING), render a mock DingTalk interactive card into `im_outbox` (channel `dingtalk`), return `{ok,cardRef:"card-<outboxId>"}`. Idempotent on outbox id.
- `POST /internal/events` (from timer-service: `{requestId,source:"timer",type:"timer.fired",domain,taskId,payload}`) → forward to host.

Console API (`/api/*`):
- `GET /api/overview` → `{tasks:[…host summaries from both domains, each with domain…], approvals:{pending:n}, clock:{now,offsetMs}}`
- `GET /api/tasks/:domain/:taskId` → host snapshot
- `GET /api/approvals?status=PENDING|ALL` → `[{outboxId,domain,taskId,tool,args,summary,status,decidedBy,decisionNote,createdAt,decidedAt,card}]`
- `POST /api/approvals/:outboxId/decision` `{action:"approve"|"reject",note?,resume?,actor?,requestId?}` (same flow as card callbacks)
- `POST /api/tasks/:domain/:taskId/memory` `{key,value,actor?}` · `POST /api/tasks/:domain/:taskId/resume` `{actor?,note?}`
- `POST /api/tasks/:domain/:taskId/vendor-reply` `{text,from?}` (finance only)
- `GET /api/im-messages` → mock DingTalk/WeCom outbound messages/cards (newest first)
- `GET /api/timers?taskId=` (proxy to timer-service) · `POST /api/clock/advance` `{hours}` (proxy to `/admin/advance`) · `POST /api/clock/reset`
- `GET /api/world/:domain` (proxy to tool-proxy `/v1/_world` with admin token)
- Demo triggers (build the realistic inbound payloads and run them through the same code path as the external endpoints, with a fresh requestId unless supplied):
  `POST /api/demo/sentry` `{requestId?}` · `POST /api/demo/finance` `{text?,requestId?}`
  Default sample texts live in the gateway (SRE: NPE `Cannot read properties of undefined (reading 'discount')` on service `order-api`; finance: 闲鱼回收订单 PO-2026-0417，实付 1600 元，比采购单 1280 多出 320 元).
