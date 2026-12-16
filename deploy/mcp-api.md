# Nx Inbox MCP 与 REST 参考（v0.9.1）

本文与代码保持一致：`tools/list` 返回的工具、REST 路径、scope 矩阵与错误码
都以本页为准。默认情况下个人访问令牌与命名令牌均没有 `send` 权限，任何调用方都不能一次
调用发出邮件——发送默认发生在「有邮箱确认权限的登录会话 + 确认页勾选 `confirmed: true`」或
运维发送令牌处理自己创建的草稿时；仅当用户在个人设置中显式开启「允许 MCP 直接发信」（默认关闭）后，
该用户的个人访问令牌与命名令牌才可看到并调用 `send` 工具，沿用 `prepare_draft` → `send`（`confirmed: true`）两步流程，且仍受绑定邮箱、邮箱 `confirm` 权限与全部出站护栏约束。

## MCP

- 传输：Streamable HTTP；路径 `/mcp`（经反代时在 `/nx-inbox` 前缀下）。
- 鉴权：`Authorization: Bearer <token>`。个人访问令牌在 Web 工作台「在 AI 里使用」
  页面获取；服务级令牌为 `NX_INBOX_API_TOKEN`（读者）与 `NX_INBOX_SEND_TOKEN`
  （发送口令，只用于运维自己的草稿）。
- `tools/list` 按调用方身份与 scope 过滤（共 18 个工具）：没有 `send` 的调用方看不到 `send` 工具；邮箱连接配置工具（`list_mailbox_connections`、`connect_imap_mailbox`、`update_imap_mailbox`、`start_oauth_connect`、`set_mailbox_enabled`、`delete_mailbox_connection`）仅对个人访问令牌可见与可用，静态服务令牌和绑定邮箱的命名令牌均返回 `forbidden`，且删除连接必须显式传入 `confirmed: true`。

## 工具一览

| 工具 | 所需 scope | 说明 |
| --- | --- | --- |
| `list_mailboxes` | read | 列出当前用户可见的邮箱连接 |
| `search` | read | 默认按主题/发件人关键词搜索；`includeBody: true` 时再逐封匹配纯文本正文。可选 `mailboxId` |
| `read` | read | 按 provider message id 读一封信。返回纯文本正文和附件元数据，不返回 HTML，不含附件字节 |
| `download_attachment` | read | 下载一个附件的字节。超过 10 MB 不返回内容。审计不记录文件内容 |
| `list_thread` | read | 按会话返回一串邮件摘要 |
| `prepare_draft` | draft | 创建草稿（可带附件，30 分钟过期；必填 `idempotency_key`；支持 `replyToMessageId`、`replyToMailboxId`、`includeSignature`） |
| `get_draft` | draft | 读取草稿快照。附件只给名称、类型和大小 |
| `organize` | organize | `mark_read` / `star` / `unstar` / `archive` / `junk` / `move`。`move` 需要 `destinationMailboxId`。没有永久删除 |
| `claim_messages` | read | 按 consumer 领取收件租约。同一封信同时只有一个未过期租约 |
| `complete_claim` | read | 完成自己持有的租约。过期或别人的租约不能完成 |
| `prepare_calendar_reply` | draft | 为日历邀请生成待确认草稿（accept / decline / tentative），不直接发送 |
| `send` | send | 确认发送一份 `prepared` 草稿，必须 `confirmed: true`；可选 `dryRun: true` 仅本次干跑 |
| `list_mailbox_connections` | 个人访问令牌 | 列出本人的 IMAP 与 OAuth 邮箱连接状态、SMTP 状态及 OAuth 可用性，不返回密码或密钥 |
| `connect_imap_mailbox` | 个人访问令牌 | 连接并验证新的 IMAP 邮箱（支持普通密码与邮箱授权码，可选配置 SMTP） |
| `update_imap_mailbox` | 个人访问令牌 | 更新已有 IMAP 邮箱的服务器、端口、用户名、密码/授权码或 SMTP 配置，并重新探测连接 |
| `start_oauth_connect` | 个人访问令牌 | 为 `google` / `microsoft` / `outlook` 生成 OAuth 授权链接（`authorizeUrl`），不写入审计 |
| `set_mailbox_enabled` | 个人访问令牌 | 启停本人的 IMAP 或 OAuth 邮箱连接 |
| `delete_mailbox_connection` | 个人访问令牌 | 删除本人的 IMAP 或 OAuth 邮箱连接，必须传入 `confirmed: true` |

## REST 路径（会话鉴权）

Web 会话使用 `HttpOnly` Cookie（`nx_inbox_session`）；移动端原生会话使用 `X-Nx-Session` 请求头。下文标注「仅登录会话」的端点一律拒绝 Bearer Token（返回 403 `session_required`）。

### 邮件、草稿、审批与审计

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/mail/mailboxes?refresh=` | 邮箱连接与文件夹列表（含每连接 `signature` / `signatureEnabled`） |
| `GET /api/mail/search?query=&mailboxId=&sender=&since=&before=&includeBody=&refresh=&cursor=&limit=` | 搜索。`includeBody=1` 时匹配范围含正文 |
| `GET /api/mail/messages/:id?mailboxId=` | 读信。页面响应含消毒后的 HTML；正文另有纯文本，附件含 ClamAV `scan` 状态 |
| `GET /api/mail/messages/:id/attachments/:index?mailboxId=` | 下载附件字节。超过 10 MB 返回 413 |
| `GET /api/mail/messages/:id/thread?mailboxId=` | 同一会话的邮件摘要 |
| `POST /api/mail/messages/:id/organize` | 整理邮件，body `{"mailboxId","action","destinationMailboxId?"}` |
| `POST /api/mail/drafts` | 创建草稿（幂等键可用 `Idempotency-Key` 头或 `idempotency_key`；支持 `replyToMessageId`、`replyToMailboxId`、`includeSignature`；来源记为 `web`） |
| `GET /api/mail/drafts?status=&mailboxId=` | 本人的草稿队列。`status` 可为 `prepared` / `sending` / `send_unknown` / `sent` / `rejected` / `expired`。不返回正文 |
| `GET /api/mail/drafts/:id` | 草稿快照；返回 `draft`（含 `replyToMessageId` / `inReplyTo` / `references` / `threadId` / `ownerEmail`，状态可为 `send_unknown`）、`quota`、`ruleWarnings` 及确认权限 `canConfirm` |
| `GET /api/mail/approvals?bucket=pending` | 仅登录会话；跨人待审批队列。`bucket` 可为 `pending` / `mine` / `rejected`，按邮箱确认权限过滤 |
| `POST /api/mail/drafts/:id/reject` | 拒绝草稿；跨人拒绝仅登录会话，须有邮箱 `confirm` 权限并提供原因码 `reason` |
| `POST /api/mail/drafts/:id/send` | 确认发送，body 必须 `{"confirmed": true}`，可选 `dryRun: true` 仅本次干跑；跨人确认仅登录会话且须有邮箱 `confirm` 权限 |
| `POST /api/mail/claims` | 领取收件。body：`consumer`（必填）、可选 `mailboxId`、`limit`、`leaseSeconds` |
| `POST /api/mail/claims/:id/complete` | 完成领取。body：`{"consumer":"..."}` |
| `POST /api/mail/calendar-replies` | 生成日历回复草稿。body：`messageId`、`mailboxId`、`response`（accept/decline/tentative）、`idempotency_key` |
| `GET /api/audit?since=&before=&action=&operator=` | 只读审计；登录会话用户需具备 `admin` 角色（非管理员返回 403 `admin_required`），只返回本人操作记录（最多 100 条），不含正文、主题、令牌、密码 |

### 认证、配对与设备会话

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/auth/status` | 当前登录态、注册开关、邮箱验证策略与角色 |
| `POST /api/auth/signup` | 自助注册 `{email, password, terms: true}`（受 `NX_INBOX_OPEN_REGISTRATION` 控制；空库首用户为 `admin`） |
| `POST /api/auth/verify` | 提交邮箱与 6 位验证码 `{email, code}` 完成验证并自动登录 |
| `POST /api/auth/verify/resend` | 重发邮箱验证验证码 `{email}` |
| `POST /api/auth/login` | Web 密码登录 `{email, password}`，写入 `HttpOnly` Cookie |
| `POST /api/auth/forgot` | 发起密码重置 `{email}`（`test` 模式返回 `testCode`） |
| `POST /api/auth/reset` | 提交 `{email, code, password}` 重置密码并吊销全部会话与令牌 |
| `POST /api/auth/logout` | 登出当前 Web 会话并清理对应推送订阅 |
| `POST /api/auth/mobile/pair` | 仅 Web 会话；生成一次性扫码配对码与 `nxinbox://pair?server=...&code=...` URI |
| `POST /api/auth/mobile/pair/exchange` | 用一次性配对码交换移动端会话 `{code, deviceName?, platform?}`，返回 `sessionToken` |
| `POST /api/auth/mobile/login` | 移动端密码登录 `{email, password, deviceName?, platform?}`（`platform`: `ios` / `android` / `other`），返回 `sessionToken` |
| `POST /api/auth/mobile/refresh` | 仅移动端会话；轮换 `sessionToken`（含短宽限期并同步更新推送订阅绑定） |
| `POST /api/auth/mobile/logout` | 仅移动端会话；吊销当前移动端会话并删除其推送订阅 |
| `GET /api/account/sessions` | 仅登录会话（拒绝 Bearer）；列出当前用户所有活跃 Web 与移动端会话元数据 |
| `DELETE /api/account/sessions/:id` | 仅登录会话（拒绝 Bearer）；吊销指定设备会话并立即断开其 SSE 与推送订阅 |

### 账号管理、策略、连接、令牌与 Webhook

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/account/send-policy` | 仅管理员登录会话（拒绝 Bearer；非管理员返回 403 `admin_required`），读取有效 dry-run、实例配额与用量、可见连接的配额及收件人白名单 |
| `POST /api/account/send-policy` | 仅管理员登录会话；保存 dry-run 覆盖、实例收件人白名单、连接配额及白名单 |
| `GET /api/account/members` | 仅管理员登录会话（非管理员返回 403 `admin_required`），读取成员角色和邮箱授权矩阵 |
| `POST /api/account/members/:id/role` | 仅管理员会话，设置 `member` / `approver` / `admin`，不能移除最后一名管理员 |
| `POST /api/account/grants` | 仅管理员会话，设置 `{userId, mailboxId, level}`，level 为 `none` / `read` / `draft` / `organize` / `confirm` |
| `GET /api/account/access-config` | 获取本人个人访问令牌、MCP 直接发信开关状态（`mcpDirectSend`）与 MCP 连接参数 |
| `POST /api/account/access-config/rotate` | 轮换本人个人访问令牌 |
| `GET /api/account/mcp-direct-send` | 仅登录会话（拒绝 Bearer）；读取当前账号的「允许 MCP 直接发信」开关状态（默认 `false`） |
| `POST /api/account/mcp-direct-send` | 仅登录会话（拒绝 Bearer）；设置当前账号的「允许 MCP 直接发信」开关 `{enabled: boolean}`，开启后本人个人令牌与所有命名令牌获得 `send` scope |
| `GET /api/account/access-tokens` | 仅登录会话，列出本人的有效命名令牌元数据，不返回明文 |
| `POST /api/account/access-tokens` | 仅登录会话，按 `{name, profile, mailboxIds}` 创建令牌；绑定有权限的 IMAP 或 OAuth 连接 ID，明文只返回一次 |
| `POST /api/account/access-tokens/:id/revoke` | 仅登录会话，吊销本人命名令牌，立即失效 |
| `GET /api/account/mailboxes` | 本人的连接；响应分别返回 `mailboxes`（IMAP）与 `oauth`（均含 `signature` / `signatureEnabled`） |
| `POST /api/account/connect` | 连接并验证新的 IMAP / SMTP 邮箱 |
| `POST /api/account/mailboxes/:id/state` | 本人 IMAP / OAuth 连接启停，body 为 `{enabled: boolean}` |
| `POST /api/account/mailboxes/:id/signature` | 设置本人 IMAP / OAuth 连接签名，body `{signature?: string, enabled?: boolean}`（纯文本上限 2000 字符；回复时自动插在引用原文前） |
| `DELETE /api/account/mailboxes/:id` | 吊销本人的 IMAP / OAuth 连接并清理对应签名 |
| `GET /api/account/oauth/status` | 查询 Google / Microsoft OAuth 应用环境变量是否配置完整 |
| `GET /api/account/oauth/:provider/start` | Web 端生成 OAuth 授权 URL（`provider`: `microsoft` / `outlook` / `google`） |
| `POST /api/account/oauth/:provider/start` | 移动端 PKCE 启动 `{client: "mobile", codeChallenge}` |
| `GET /api/account/oauth/:provider/callback` | Google / Microsoft OAuth 授权回调 |
| `POST /api/account/oauth/:provider/complete` | 仅移动端会话；提交 `{handoff, codeVerifier}` 完成 PKCE 授权交换 |
| `GET /api/account/webhooks` | 仅登录会话（拒绝 Bearer）；列出本人 Webhook 配置、可用事件及最近 30 条投递元数据记录 |
| `POST /api/account/webhooks` | 仅登录会话；创建签名 Webhook `{name, url, events?, mailboxIds?, secret?, includeSubject?, includeText?}`（强制公网 `https://` + DNS 防 SSRF） |
| `PATCH /api/account/webhooks/:id` | 仅登录会话；更新 Webhook 名称、回调地址、事件、邮箱范围、载荷开关或启停状态 |
| `DELETE /api/account/webhooks/:id` | 仅登录会话；删除本人 Webhook |
| `POST /api/account/webhooks/:id/rotate-secret` | 仅登录会话；轮换 Webhook 签名密钥，返回新明文一次 |
| `POST /api/account/webhooks/:id/test` | 仅登录会话；发送一条 `webhook.test` 签名测试投递并记录元数据 |

### 移动端实时事件与零正文推送

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/mobile/events` | 仅登录会话（拒绝 Bearer）；SSE 实时事件流（`text/event-stream`），推送零正文事件（`mail.received` / `draft.prepared` / `approval.requested` / `draft.expiring`），支持 `Last-Event-ID` 断点续传（最多 100 条，失效发 `event: resync`）、30 秒心跳；单用户最多 3 条、全实例最多 300 条连接 |
| `GET /api/mobile/notify-preview?event=&id=&mailboxId=&includeSubject=` | 仅登录会话（拒绝 Bearer）；按事件与资源 ID 拉取端内通知预览（`includeSubject=1` 时附带最多 60 字符主题预览，不记 `message_read` 审计） |
| `GET /api/mobile/send-summary` | 仅登录会话（拒绝 Bearer）；读取当前有效 `dryRun` 与实例小时配额用量 |
| `PUT /api/mobile/push/subscription` | 仅登录会话（拒绝 Bearer）；为当前会话注册或更新零正文推送 `{transport: "apns_relay" \| "fcm_relay" \| "unifiedpush", endpointOrToken, events?, quietHours?}` |
| `DELETE /api/mobile/push/subscription` | 仅登录会话（拒绝 Bearer）；删除当前会话的零正文推送订阅 |
| `POST /api/mobile/push/test` | 仅登录会话（拒绝 Bearer）；向当前会话订阅发送一条 `push.test` 零正文测试推送 |

`prepare_draft` 的来源记为 `mcp`。队列不另存一份正文。回复场景传入 `replyToMessageId`（与可选 `replyToMailboxId`）时，草稿创建阶段校验同连接权限并绑定 `In-Reply-To` / `References` / `threadId`；`includeSignature` 默认遵循连接签名启用状态，可单封覆盖。

发送策略写入 body 为 `{dryRun, instanceAllowlist: {enabled, addresses}, connections}`。
`dryRun: null` 恢复环境默认；每个连接项为
`{mailboxId, hourlyLimit, allowlistEnabled, allowlist}`，`hourlyLimit: null` 继承实例配额。
名单匹配全部 To/Cc/Bcc；连接启用自己的名单时使用连接名单，否则继承实例名单。

命名令牌 profile 固定为 `readonly`（read）、`draft`（read + draft）、
`organize`（read + draft + organize），默认不包含 `send`；仅当所属用户在个人设置中显式开启「允许 MCP 直接发信」后，该用户的个人访问令牌与命名令牌才额外获得 `send` scope（仍受绑定邮箱、本人草稿归属、邮箱 `confirm` 权限及所有出站护栏限制）。创建时校验邮箱权限，
使用时仍受绑定连接与当前授权限制。邮箱所有者始终拥有该邮箱的 `confirm` 权限；
角色本身不代替邮箱授权。跨人拒绝的原因码为 `wrong_recipient`、`wrong_content`、
`not_needed`、`policy`、`other`，审计只记录原因码。

## scope 矩阵

| 调用方 | 读 / 搜索 / 整理 | 草稿 | 发送 |
| --- | --- | --- | --- |
| 登录会话（本人） | ✅ | ✅ | 仅 REST `POST /api/mail/drafts/:id/send` 且 `confirmed === true` |
| 个人访问令牌 | ✅ | ✅ | 默认 ❌（`tools/list` 看不到 `send`）；用户在设置开启「允许 MCP 直接发信」后 ✅（仅本人草稿、有 `confirm` 权限且 `confirmed === true`）；可用 6 个邮箱连接管理工具 |
| `NX_INBOX_API_TOKEN` | ✅ | ✅（仅自己的草稿） | ❌ |
| `NX_INBOX_SEND_TOKEN` | ✅ | ✅（仅自己的草稿） | ✅ 仅自己的草稿且 `confirmed === true` |
| 命名令牌 | 按 profile 与绑定邮箱 | 按 profile 与绑定邮箱 | 默认 ❌；所属用户开启「允许 MCP 直接发信」后 ✅（仅绑定邮箱上的本人草稿、有 `confirm` 权限且 `confirmed === true`） |
| 获得邮箱授权的其他成员会话 | 按邮箱授权等级 | 按邮箱授权等级 | 需 `confirm` 权限、有效草稿及人工确认 |
| 未获得邮箱授权的其他用户 | 404 | 404 | 404 |

会话身份优先于 Bearer：浏览器里粘贴发送口令不能发送别人的草稿，也不能
代替本人会话。发送策略接口、审计日志、成员矩阵、审批队列、Webhook 管理、会话管理及移动端推送/SSE 接口均要求登录会话（其中审计、发送策略与成员矩阵还要求 `admin` 角色），即使同时带会话与 Bearer 也会返回 403 `session_required`。

## `confirmed` 规则与发送闸门

- `confirmed` 必须是布尔值 `true`；缺省、`false` 或字符串 `"true"` 都不生效。
- 默认 `NX_INBOX_SEND_DRY_RUN=true`：规则通过后确认只做干跑，不触发任何传输；单次调用可传 `dryRun: true` 仅当次干跑而不改动全局开关。
  规则未通过时，即使 dry-run 开启也拦截，不记成一次成功的干跑。
- 确认前先走出站规则：空正文、残留占位符（如 `{name}`）、10 分钟内与已发送
  邮件完全相同。拦截时不提交、不占小时配额，审计 `send_rejected` 的 `reason`
  只记原因码（`empty_body`、`leftover_placeholder`、`duplicate`、
  `claimed_attachment`），不记正文或占位符原文。正文或主题声称有附件但草稿
  没有附件时拦截，有附件则不拦截。
- 收件人白名单在 dry-run 和真实发送时均生效；未命中返回 `recipient_not_allowlisted`，不提交、不占配额。
- 规则通过后，真实提交前依次校验：邮箱不是 stub → 该连接具备发送通道（IMAP 需 SMTP 主机，Microsoft Graph / Gmail API 需有效 OAuth）→
  发件人等于该连接已授权地址（忽略大小写，`.invalid` 一律拒绝）→ 小时配额未用尽。
- 同一草稿只会真实提交一次：重复确认返回首次的 `providerMessageId`；
  并发确认只有一次提交；明确提交前传输错误（如认证或连接失败）回到 `prepared` 可重试；
  提交中进程中断停在 `sending` 返回 409 `send_in_progress`；若提交后上游投递结果未知，草稿进入 `send_unknown` 状态并锁定防重发，再确认返回 409 `send_outcome_unknown`（由人工前往已发送文件夹核对，不自动重试）。

## 错误码

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `durable_store_unavailable` | 503 | 草稿库不可用（未配置 `NX_INBOX_AUTH_PATH` 或密钥不是 32 字节） |
| `idempotency_conflict` | 409 | 同一幂等键已用于内容不同的草稿 |
| `quota_exceeded` | 429 | 小时配额已用尽（`NX_INBOX_SEND_HOURLY_LIMIT`） |
| `from_mismatch` | 400 | 发件人与连接已授权身份不一致，或地址以 `.invalid` 结尾 |
| `stub_mailbox` | 400 | stub 邮箱不支持真实发送 |
| `smtp_not_configured` | 400 | 该连接未配置可用发送通道；IMAP 需保存 SMTP 主机 |
| `recipient_not_allowlisted` | 400 | To/Cc/Bcc 中有收件人不在有效白名单内，未提交，不占配额 |
| `session_required` | 403 | 发送策略、审批队列、Webhook、会话管理或移动端事件/推送接口需要登录会话，不能用 Bearer 令牌代替 |
| `admin_required` | 403 | 审计日志、发送策略与成员授权矩阵仅允许 `admin` 角色访问 |
| `csrf_blocked` | 403 | 拒绝跨站修改请求（`Sec-Fetch-Site: cross-site` 或跨源 `Origin` 校验失败） |
| `mailbox_forbidden` | 403 | 当前用户或令牌无权操作/确认该邮箱连接（或回复/整理目标跨出了授权连接） |
| `infected_attachment` | 403 | 检测到恶意软件附件，已拦截读取或发送 |
| `send_in_progress` | 409 | 草稿正在提交中（上次提交后进程中断），不自动重试 |
| `send_outcome_unknown` | 409 | 上游投递结果未知，草稿已锁定为 `send_unknown` 防重发，请到已发送文件夹人工核对 |
| `folder_missing` | 409 | IMAP 归档/垃圾箱文件夹缺失，邮件保持原位 |
| `mailbox_exists` | 409 | 同一地址重复连接 |
| `oauth_not_configured` | 503 | 客户未配置对应的 OAuth 应用。Google 的响应带 `missing`，列出缺的 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_REDIRECT_URI` |
| `llm_off_topic` | 400 | 可选 LLM 审校认为回信答非所问。未配置审校时不会出现，也不调用模型 |
| `llm_review_unavailable` | 503 | 已启用 LLM 出站审校且未配置 `NX_INBOX_LLM_REVIEW_FAIL_OPEN=true` 时，审校服务不可用，暂停提交 |
| `lease_expired` | 409 | 领取租约已过期，需要重新领取 |
| `consumer_mismatch` | 403 | 完成领取的 consumer 不是租约持有者 |
| `calendar_not_found` | 400 | 这封邮件里没有可回复的日历邀请 |
| `claim_store_unavailable` | 503 | 未配置 `NX_INBOX_AUTH_PATH`，无法领取 |
| `empty_body` | 400 | 正文为空，未提交，不占配额 |
| `leftover_placeholder` | 400 | 主题或正文仍有 `{name}` 这类占位符，未提交，不占配额 |
| `duplicate` | 400 | 与 10 分钟内已发送的邮件完全相同，未提交，不占配额 |
| `claimed_attachment` | 400 | 正文或主题写了附件但草稿没有附件，未提交，不占配额 |
| `attachment_too_large` | 413 | 附件超过 10 MB，不返回字节 |
| `payload_too_large` | 413 | JSON 请求体超过上限（普通接口 1 MiB，`/api/mail/drafts` 与 `/mcp` 32 MiB） |
| `rate_limited` | 429 | 认证、配对或会话接口触发限流，响应带 `Retry-After` 头 |
| `draft_not_sendable` | 400 | 草稿已拒绝、已过期或当前状态不可发送 |
| `unknown_mailbox` | 400 | 草稿对应的邮箱连接不存在（可能已吊销/停用） |
| `verification_mail_unavailable` | 503 | 系统 SMTP 未配置完整，注册验证信无法投递 |

再次强调：默认情况下**个人访问令牌不能发信**。除 `NX_INBOX_SEND_TOKEN` 外，个人访问令牌与命名令牌仅在用户在设置页面主动开启「允许 MCP 直接发信」后才获得 `send` scope，且仍只能发送自己创建的、具备 `confirm` 权限且在绑定范围内的草稿，全部出站护栏照常生效。
