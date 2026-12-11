# 邮箱连接样例（QQ / 163 / 企业邮）

连接向导里只填 IMAP 主机、端口、用户名、密码（授权码）；可选填写 SMTP 主机
与端口（SMTP 不单独保存密码，发送时复用该连接的 IMAP 密码/授权码）。以下
主机名以服务商当前公告为准；引导页与代码里不出现具体厂商主机名。

## QQ 邮箱

- IMAP：`imap.qq.com`，端口 `993`（SSL）
- SMTP：`smtp.qq.com`，端口 `465`（SSL）或 `587`
- 认证：使用**授权码**（设置 → 账户 → 开启 IMAP/SMTP 服务后生成），不是网页登录密码
- 用户名：完整邮箱地址

## 163 邮箱

- IMAP：`imap.163.com`，端口 `993`（SSL）
- SMTP：`smtp.163.com`，端口 `465`（SSL）
- 认证：使用**授权码**（设置 → POP3/SMTP/IMAP → 开启并生成授权码）
- 用户名：完整邮箱地址
- 说明：Nx Inbox 的 IMAP 客户端已经发送 `Nx Inbox` 的 client 标识，无需额外配置

## 企业邮箱（自建/Exchange）

- IMAP/SMTP 主机、端口与 TLS 方式**向企业管理员索取**；不同企业的网关、端口
  与加密方式各不相同，不假设可用 Microsoft 或 Google 个人账号登录。
- 需要 Microsoft 365 邮箱时走「连接 Microsoft 365」OAuth 入口（客户自己的
  Azure 应用，租户默认 `organizations`，或用 `MS_TENANT` 指定），而不是 IMAP 密码。
- 个人 Outlook.com / Hotmail / Live 走「Outlook.com」入口。授权端点固定为
  `https://login.microsoftonline.com/consumers/oauth2/v2.0`，不使用 `MS_TENANT`。
  仍使用同一组 `MS_CLIENT_ID`、`MS_CLIENT_SECRET`、`MS_REDIRECT_URI`。Azure 应用
  的受支持帐户类型必须包含个人 Microsoft 帐户。真实邮箱要等客户自己的应用凭据，
  自动化测试只用本地替身。
- 密码/授权码只填在连接向导里，服务端以 AES-256-GCM 加密存储；不要写进
  `config.yaml` 或任何仓库文件。

## Google / Google Workspace

- 客户在自己的 Google Cloud 项目启用 Gmail API，创建 OAuth 客户端。
- 回调地址与 `GOOGLE_REDIRECT_URI` 完全一致，建议
  `https://<客户主机>/api/account/oauth/google/callback`（站点有前缀时加上前缀）。
- 需要同时设置 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_REDIRECT_URI`。
  缺任何一项时，连接页说明缺哪几项，按钮仍可点击。
- 权限：`gmail.modify`（读、改标签，不含本产品的永久删除）和 `gmail.send`。
  发送仍经草稿确认，不因接上 Gmail 而跳过人工确认。
- 刷新令牌加密存放。授权失效时连接变为 `needs_reauth`，页面上可以重新授权。
- 没有客户的 Google 租户时，真实 Gmail 调用不在本仓库验收；状态机由本地替身覆盖。

## 系统 SMTP（验证信/重置信）

注册验证与找回密码的邮件走独立的系统 SMTP：`SMTP_HOST`、`SMTP_PORT`、
`SMTP_USER`、`SMTP_PASS`、`SMTP_FROM`。它与上面用户邮箱自己的 SMTP 不是同一
条路径；未配置完整时，非 test 模式的注册会返回
`verification_mail_unavailable`。
