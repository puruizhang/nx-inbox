# Nx Inbox 运维说明（v0）

本文面向客户侧运维。数据全部落在本机卷 `/var/lib/nx-inbox`，密钥只在客户的
`.env` 或密钥管理里，Nx Inbox 不代持任何生产密钥。

## 数据布局

- 账号库：`NX_INBOX_AUTH_PATH`（默认 `/var/lib/nx-inbox/accounts.sqlite`）。
  保存用户、会话、邮箱连接（密文）、草稿（正文加密）、幂等键与发送结果。
- 审计库：`NX_INBOX_AUDIT_PATH`（默认 `/var/lib/nx-inbox/audit.sqlite`）。
  只保存时间、动作、工具、操作者与元数据，不含正文。
- 两个库是**两个独立文件**，备份与恢复都要覆盖。

## 备份

使用仓库自带的 `deploy/backup.sh`（SQLite 在线备份接口，不要直接拷贝正在
写入的文件的裸字节作为唯一手段）：

```bash
cd <nx-inbox 仓库根目录>
deploy/backup.sh /var/backups/nx-inbox/$(date +%F)
```

- 脚本按 `NX_INBOX_AUTH_PATH` / `NX_INBOX_AUDIT_PATH`（未设置时用默认路径）
  找到两个库，逐个做在线备份，写入目标目录下的 `accounts.sqlite` 与
  `audit.sqlite`。
- 源文件不存在时跳过并在输出里注明；输出不含任何数据库内容。
- 建议每天定时执行，并把目标目录纳入客户自己的备份策略。

## 恢复

```bash
docker compose stop api          # 1. 停止进程
deploy/restore.sh /var/backups/nx-inbox/<日期>   # 2. 替换两个库
docker compose start api         # 3. 启动
curl -sS http://127.0.0.1:18000/health   # 4. 检查 {"ok":true,...}
# 5. 用原用户登录，核对恢复前的草稿元数据（确认页能看到原草稿）
```

- `restore.sh` 只做文件替换，不做内容校验；恢复后务必执行第 4、5 步。
- 恢复后的账号库仍然只保存密文：用字符串搜索查不到邮件正文。

## TLS 反向代理

TLS 由客户自己的反向代理终结；Nx Inbox 监听 `127.0.0.1:18000`，不直接暴露。
把 `https://<客户主机>/nx-inbox/` 反代到 `127.0.0.1:18000` 的示例（nginx）：

```nginx
location /nx-inbox/ {
    proxy_pass http://127.0.0.1:18000/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-Host $host;
}
```

- MCP 地址按 `X-Forwarded-Proto` / `X-Forwarded-Host` 生成，反代必须透传这两个头。
- Microsoft OAuth 的回调地址必须与 `.env` 里的 `MS_REDIRECT_URI` 完全一致，
  建议 `https://<客户主机>/api/account/oauth/microsoft/callback`（有公共前缀时加上前缀）。
  授权完成后浏览器会回到连接页。
- Google OAuth 的回调地址必须与 `GOOGLE_REDIRECT_URI` 完全一致，建议
  `https://<客户主机>/api/account/oauth/google/callback`。未配置
  `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_REDIRECT_URI` 时，连接页列出缺项。
- 个人 Outlook.com 使用租户 `consumers`，与 Microsoft 365 的 `organizations`
  （或 `MS_TENANT`）分开，入口是 `/api/account/oauth/outlook/start`。
- 签名 webhook、ClamAV 和 LLM 出站审校都是可选的。不配置时不外呼、不阻断启动。
  Webhook 载荷不含正文。真实 Google / Microsoft 租户要等客户自己的应用凭据。
- 生产建议在 `.env` 打开 `NX_INBOX_COOKIE_SECURE=true`，会话 cookie 会追加
  `Secure`（仅在 HTTPS 访问下开启）。

## 配置守卫

- 运行时的令牌、限额、SMTP、OAuth 与路径只来自环境变量（`.env`）。
- `NX_INBOX_CONFIG` 指向的 `config.yaml` 只做启动守卫：文件里出现明文密码、
  机密或直写的小时限额时进程拒绝启动并指出行号；文件缺失时开发启动仍可进行。
- Compose 模板挂载的是 `config.example.yaml` 的副本，可以直接启动。

## 密钥管理

- IMAP/SMTP 凭据、OAuth client secret、API 令牌只放客户的 `.env` 或密钥管理。
- 本文与模板中的示例值一律是占位符（如 `replace-me-with-openssl-rand-hex-32`），
  不要把真实密钥写进任何仓库文件。
