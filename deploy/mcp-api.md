# Nx Inbox MCP 与 REST 参考（v0）

本文与代码保持一致：`tools/list` 返回的工具、REST 路径、scope 矩阵与错误码
都以本页为准。个人访问令牌的 scope 永远没有 `send`，任何调用方都不能一次
调用发出邮件——发送只发生在「有邮箱确认权限的登录会话 + 确认页勾选 `confirmed: true`」或
运维发送令牌处理自己创建的草稿时。

## MCP

- 传输：Streamable HTTP；路径 `/mcp`（经反代时在 `/nx-inbox` 前缀下）。
- 鉴权：`Authorization: Bearer <token>`。个人访问令牌在 Web 工作台「在 AI 里使用」
  页面获取；服务级令牌为 `NX_INBOX_API_TOKEN`（读者）与 `NX_INBOX_SEND_TOKEN`
  （发送口令，只用于运维自己的草稿）。
- `tools/list` 按调用方身份与 scope 过滤：没有 `send` 的调用方看不到 `send` 工具；邮箱连接配置工具（`list_mailbox_connections`、`connect_imap_mailbox`、`update_imap_mailbox`、`start_oauth_connect`、`set_mailbox_enabled`、`delete_mailbox_connection`）仅对个人访问令牌可见与可用，静态服务令牌和绑定邮箱的命名令牌均返回 `forbidden`，且删除连接必须显式传入 `confirmed: true`。

## 工具一览

| 工具 | 所需 scope | 说明 |
| --- | --- | --- |
| `list_mailboxes` | read | 列出当前用户可见的邮箱连接 |
| `search` | read | 默认按主题/发件人关键词搜索；`includeBody: true` 时再逐封匹配纯文本正文。可选 `mailboxId` |
| `read` | read | 按 provider message id 读一封信。返回纯文本正文和附件元数据，不返回 HTML，不含附件字节 |
| `download_attachment` | read | 下载一个附件的字节。超过 10 MB 不返回内容。审计不记录文件内容 |
| `list_thread` | read | 按会话返回一串邮件摘要 |
| `prepare_draft` | draft | 创建草稿（可带附件；服务端快照，30 分钟过期；必填 `idempotency_key`） |
| `get_draft` | draft | 读取草稿快照。附件只给名称、类型和大小 |
| `organize` | organize | `mark_read` / `star` / `unstar` / `archive` / `junk` / `move`。`move` 需要 `destinationMailboxId`。没有永久删除 |
| `claim_messages` | read | 按 consumer 领取收件租约。同一封信同时只有一个未过期租约 |
| `complete_claim` | read | 完成自己持有的租约。过期或别人的租约不能完成 |
| `prepare_calendar_reply` | draft | 为日历邀请生成待确认草稿（accept / decline / tentative），不直接发送 |
| `send` | send | 确认发送一份 `prepared` 草稿，必须 `confirmed: true` |
| `list_mailbox_connections` | 个人访问令牌 | 列出本人的 IMAP 与 OAuth 邮箱连接状态、SMTP 状态及 OAuth 可用性，不返回密码或密钥 |
| `connect_imap_mailbox` | 个人访问令牌 | 连接并验证新的 IMAP 邮箱（支持普通密码与邮箱授权码，可选配置 SMTP） |
| `update_imap_mailbox` | 个人访问令牌 | 更新已有 IMAP 邮箱的服务器、端口、用户名、密码/授权码或 SMTP 配置，并重新探测连接 |
| `start_oauth_connect` | 个人访问令牌 | 为 `google` / `microsoft` / `outlook` 生成 OAuth 授权链接（`authorizeUrl`），不写入审计 |
| `set_mailbox_enabled` | 个人访问令牌 | 启停本人的 IMAP 或 OAuth 邮箱连接 |
| `delete_mailbox_connection` | 个人访问令牌 | 删除本人的 IMAP 或 OAuth 邮箱连接，必须传入 `confirmed: true` |

## REST 路径（会话鉴权）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/mail/mailboxes` | 邮箱连接列表 |
| `GET /api/mail/search?query=&mailboxId=&sender=&since=&before=&includeBody=&cursor=&limit=` | 搜索。`includeBody=1` 时匹配范围含正文 |
| `GET /api/mail/messages/:id?mailboxId=` | 读信。页面响应含消毒后的 HTML；正文另有纯文本 |
| `GET /api/mail/messages/:id/attachments/:index?mailboxId=` | 下载附件字节。超过 10 MB 返回 413，不返回内容 |
| `GET /api/mail/messages/:id/thread?mailboxId=` | 同一会话的邮件摘要 |
| `POST /api/mail/messages/:id/organize` | 整理邮件，body `{"mailboxId","action","destinationMailboxId?"}` |
| `POST /api/mail/drafts` | 创建草稿（幂等键可用 `Idempotency-Key` 头或 body 字段；来源记为 `web`） |
| `GET /api/mail/drafts?status=&mailboxId=` | 本人的草稿队列。状态为 `prepared` / `sending` / `sent` / `rejected` / `expired`。不返回正文 |
| `GET /api/mail/drafts/:id` | 草稿快照 |
| `GET /api/mail/approvals?bucket=pending` | 仅登录会话；跨人待审批队列。`bucket` 可为 `pending` / `mine` / `rejected`，按邮箱确认权限过滤 |
| `POST /api/mail/drafts/:id/reject` | 拒绝草稿；跨人拒绝仅登录会话，须有邮箱 `confirm` 权限并提供原因码 `reason` |
| `POST /api/mail/drafts/:id/send` | 确认发送，body 必须 `{"confirmed": true}`；跨人确认仅登录会话且须有邮箱 `confirm` 权限 |
| `POST /api/mail/claims` | 领取收件。body：`consumer`（必填）、可选 `mailboxId`、`limit`、`leaseSeconds` |
| `POST /api/mail/claims/:id/complete` | 完成领取。body：`{"consumer":"..."}` |
| `POST /api/mail/calendar-replies` | 生成日历回复草稿。body：`messageId`、`mailboxId`、`response`（accept/decline/tentative）、`idempotency_key` |
| `GET /api/audit?since=&before=&action=&operator=` | 只读审计。登录用户只能看到自己的记录，不返回正文、主题、令牌、密码 |
| `GET /api/account/send-policy` | 仅登录会话，读取有效 dry-run、实例配额与用量、可见连接的配额及收件人白名单 |
| `POST /api/account/send-policy` | 仅登录会话且管理员可写；保存 dry-run 覆盖、实例收件人白名单、连接配额及白名单 |
| `GET /api/account/members` | 仅登录会话，读取成员角色和邮箱授权矩阵 |
| `POST /api/account/members/:id/role` | 仅管理员会话，设置 `member` / `approver` / `admin`，不能移除最后一名管理员 |
| `POST /api/account/grants` | 仅管理员会话，设置 `{userId, mailboxId, level}`，level 为 `none` / `read` / `draft` / `organize` / `confirm` |
| `GET /api/account/access-tokens` | 仅登录会话，列出本人的有效命名令牌元数据，不返回明文 |
| `POST /api/account/access-tokens` | 仅登录会话，按 `{name, profile, mailboxIds}` 创建令牌；绑定有权限的 IMAP 或 OAuth 连接 ID，明文只返回一次 |
| `POST /api/account/access-tokens/:id/revoke` | 仅登录会话，吊销本人命名令牌，立即失效 |
| `GET /api/account/mailboxes` | 本人的连接；响应分别返回 `mailboxes`（IMAP）与 `oauth`，管理页面合并展示 |
| `POST /api/account/mailboxes/:id/state` | 本人 IMAP / OAuth 连接启停，body 为 `{enabled: boolean}` |
| `DELETE /api/account/mailboxes/:id` | 吊销本人的 IMAP / OAuth 连接 |

`prepare_draft` 的来源记为 `mcp`。队列不另存一份正文。

账号与连接管理：`/api/auth/*`（注册、登录、验证、找回、登出）与
`/api/account/*`（连接、启停、吊销、访问令牌、Microsoft 365 / Outlook.com / Google OAuth）。

发送策略写入 body 为 `{dryRun, instanceAllowlist: {enabled, addresses}, connections}`。
`dryRun: null` 恢复环境默认；每个连接项为
`{mailboxId, hourlyLimit, allowlistEnabled, allowlist}`，`hourlyLimit: null` 继承实例配额。
名单匹配全部 To/Cc/Bcc；连接启用自己的名单时使用连接名单，否则继承实例名单。

命名令牌 profile 固定为 `readonly`（read）、`draft`（read + draft）、
`organize`（read + draft + organize），绝不包含 `send`；创建时校验邮箱权限，
使用时仍受绑定连接与当前授权限制。邮箱所有者始终拥有该邮箱的 `confirm` 权限；
角色本身不代替邮箱授权。跨人拒绝的原因码为 `wrong_recipient`、`wrong_content`、
`not_needed`、`policy`、`other`，审计只记录原因码。

## scope 矩阵

| 调用方 | 读 / 搜索 / 整理 | 草稿 | 发送 |
| --- | --- | --- | --- |
| 登录会话（本人） | ✅ | ✅ | 仅 REST `POST /api/mail/drafts/:id/send` 且 `confirmed === true` |
| 个人访问令牌 | ✅ | ✅ | ❌（`tools/list` 看不到 `send`） |
| `NX_INBOX_API_TOKEN` | ✅ | ✅（仅自己的草稿） | ❌ |
| `NX_INBOX_SEND_TOKEN` | ✅ | ✅（仅自己的草稿） | ✅ 仅自己的草稿且 `confirmed === true` |
| 命名令牌 | 按 profile 与绑定邮箱 | 按 profile 与绑定邮箱 | ❌ |
| 获得邮箱授权的其他成员会话 | 按邮箱授权等级 | 按邮箱授权等级 | 需 `confirm` 权限、有效草稿及人工确认 |
| 未获得邮箱授权的其他用户 | 404 | 404 | 404 |

会话身份优先于 Bearer：浏览器里粘贴发送口令不能发送别人的草稿，也不能
代替本人会话。发送策略接口、审批队列及跨人审批拒绝 Bearer，即使同时带会话也不例外。

## `confirmed` 规则与发送闸门

- `confirmed` 必须是布尔值 `true`；缺省、`false` 或字符串 `"true"` 都不生效。
- 默认 `NX_INBOX_SEND_DRY_RUN=true`：规则通过后确认只做干跑，不触发任何传输。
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
  并发确认只有一次提交；传输失败回到 `prepared` 可重试；提交后进程中断的
  草稿停在 `sending`，再确认返回 409 `send_in_progress`，不自动重试。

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
| `session_required` | 403 | 发送策略、审批队列或跨人审批需要登录会话，不能用 Bearer 令牌代替 |
| `send_in_progress` | 409 | 草稿正在提交中（上次提交后进程中断），不自动重试 |
| `folder_missing` | 409 | IMAP 归档/垃圾箱文件夹缺失，邮件保持原位 |
| `mailbox_exists` | 409 | 同一地址重复连接 |
| `oauth_not_configured` | 503 | 客户未配置对应的 OAuth 应用。Google 的响应带 `missing`，列出缺的 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_REDIRECT_URI` |
| `llm_off_topic` | 400 | 可选 LLM 审校认为回信答非所问。未配置审校时不会出现，也不调用模型 |
| `lease_expired` | 409 | 领取租约已过期，需要重新领取 |
| `consumer_mismatch` | 403 | 完成领取的 consumer 不是租约持有者 |
| `calendar_not_found` | 400 | 这封邮件里没有可回复的日历邀请 |
| `claim_store_unavailable` | 503 | 未配置 `NX_INBOX_AUTH_PATH`，无法领取 |
| `empty_body` | 400 | 正文为空，未提交，不占配额 |
| `leftover_placeholder` | 400 | 主题或正文仍有 `{name}` 这类占位符，未提交，不占配额 |
| `duplicate` | 400 | 与 10 分钟内已发送的邮件完全相同，未提交，不占配额 |
| `claimed_attachment` | 400 | 正文或主题写了附件但草稿没有附件，未提交，不占配额 |
| `attachment_too_large` | 413 | 附件超过 10 MB，不返回字节 |
| `draft_not_sendable` | 400 | 草稿已拒绝或已过期 |
| `unknown_mailbox` | 400 | 草稿对应的邮箱连接不存在（可能已吊销/停用） |
| `verification_mail_unavailable` | 503 | 系统 SMTP 未配置完整，注册验证信无法投递 |

再次强调：**个人访问令牌不能发信**。配 `send` scope 的只有 `NX_INBOX_SEND_TOKEN`，
而且它也只能发送自己创建的草稿。
