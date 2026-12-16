# Nx Inbox 运维说明（v0）

本文面向客户侧运维。数据全部落在本机命名卷 `nx-inbox-state`（容器内挂载路径 `/var/lib/nx-inbox`），密钥只在客户的 `.env` 或密钥管理里，Nx Inbox 不代持任何生产密钥。

## 数据布局

- 账号库：`NX_INBOX_AUTH_PATH`（默认 `/var/lib/nx-inbox/accounts.sqlite`）。
  保存用户、会话、邮箱连接（密文）、草稿（正文加密）、幂等键、发送结果、Webhook 与推送订阅。
- 审计库：`NX_INBOX_AUDIT_PATH`（默认 `/var/lib/nx-inbox/audit.sqlite`）。
  只保存时间、动作、工具、操作者与元数据，不含正文。
- 邮件缓存库：`NX_INBOX_CACHE_PATH`（未设置时默认为 `$(dirname "$NX_INBOX_AUTH_PATH")/mail-cache.sqlite`，Compose 下即 `/var/lib/nx-inbox/mail-cache.sqlite`；设为 `off` 或 `disabled` 可禁用）。
  仅作加速检索与读信的可重建缓存；执行恢复时会自动清理过期缓存文件。
- 账号库与审计库是**两个独立文件**，备份与恢复都要覆盖。

## 备份

镜像内已打包 `/app/deploy/backup.sh` 与 `/app/deploy/restore.sh`（也可在源码根目录执行 `deploy/backup.sh`）。使用 SQLite 在线备份接口（不要直接拷贝正在写入的文件的裸字节作为唯一手段）：

```bash
# 方式 A：直接对运行中的容器执行在线备份（建议将目标目录挂载到宿主机备份盘或随后 docker cp 导出）
docker exec nx-inbox-api /app/deploy/backup.sh /var/lib/nx-inbox/backups/$(date +%F)

# 方式 B：在源码根目录直接执行（本地/非容器部署）
deploy/backup.sh /var/backups/nx-inbox/$(date +%F)
```

- 脚本按 `NX_INBOX_AUTH_PATH` / `NX_INBOX_AUDIT_PATH`（未设置时用默认路径）找到两个库，逐个通过 `db.backup()` 在线备份到暂存文件并校验 `PRAGMA integrity_check`，随后以 `0600` 权限原子落盘为 `accounts.sqlite` 与 `audit.sqlite`，并写入校验清单 `manifest.json`（含各文件 SHA-256 与字节长度）。
- 任一必需的源数据库不存在时立即非零退出并报错；输出仅含文件路径与校验结果，不含任何数据库内容。
- 建议每天定时执行，并将备份目录离线或异地纳入客户备份策略。

## 恢复

```bash
# 1. 必须先停止正在访问数据库的 api 容器
docker compose stop api

# 2. 使用挂载同一命名卷 nx-inbox-state 的一次性容器执行恢复（将宿主机备份只读挂载至 /backups）
docker compose run --rm --no-deps -v /var/backups/nx-inbox:/backups:ro api /app/deploy/restore.sh /backups/<日期>
# 源码/本地部署可直接执行：
# deploy/restore.sh /var/backups/nx-inbox/<日期>

# 3. 启动服务并检查健康状态
docker compose start api
curl -sS http://127.0.0.1:18000/health   # 4. 检查 {"ok":true,...}
# 5. 用原用户登录，核对恢复前的草稿元数据（确认页能看到原草稿）
```

- `restore.sh` 默认**强制要求**备份目录存在 `manifest.json`，逐个核对 `accounts.sqlite` 与 `audit.sqlite` 的 SHA-256 与字节长度，并对备份源文件与暂存副本执行 `PRAGMA integrity_check`；任一不匹配会立即中止，且不覆盖线上库。
- 若确需恢复早期未生成 `manifest.json` 的历史备份，可显式传入 `--skip-verify`（`restore.sh --skip-verify <备份目录>`），仍会执行 SQLite `integrity_check`。
- 覆盖前脚本会检测 `lsof` / `fuser` 与 SQLite `BEGIN EXCLUSIVE` 锁状态，若仍有进程占用或锁定目标库会立即失败退出；替换过程保留 `.pre-restore` 回滚点并清理旧 `-wal` / `-shm`，成功后自动删除过期的 `mail-cache.sqlite`（或 `NX_INBOX_CACHE_PATH`）及其 `-wal` / `-shm` 边车文件，防止旧缓存与已恢复账号数据冲突。
- 恢复后的账号库仍然只保存密文：用字符串搜索查不到邮件正文。

## TLS 反向代理

TLS 由客户自己的反向代理终结；Nx Inbox 监听 `127.0.0.1:18000`，不直接暴露。
把 `https://<客户主机>/nx-inbox/` 反代到 `127.0.0.1:18000` 的示例（nginx）：

```nginx
location /nx-inbox/ {
    client_max_body_size 32m;
    proxy_pass http://127.0.0.1:18000/;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-Host $host;
}
```

- `client_max_body_size 32m`：草稿接口支持最大 20 MB 附件（base64 JSON 请求体上限 32 MiB），避免 Nginx 默认 `1m` 提前截断并返回 413。
- `proxy_http_version 1.1`、`proxy_set_header Connection ""` 与 `proxy_buffering off`：确保移动端 SSE 实时事件流（`/api/mobile/events`）及 30 秒心跳即时下发，不被代理缓冲或因 HTTP/1.0 断开。
- 置于 Nginx / Caddy 后部署时，务必在 `.env` 开启 `NX_INBOX_TRUST_PROXY=true`，服务端才会读取 `X-Forwarded-For` / `X-Real-IP` 进行按客户端 IP 的登录/注册限流。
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

- 首次启动前须生成并配置 `NX_INBOX_CREDENTIALS_KEY`（`openssl rand -hex 32`）。
- IMAP/SMTP 凭据、OAuth client secret、API 令牌只放客户的 `.env` 或密钥管理。
- 本文与模板中的示例值一律是占位符（如 `replace-me-with-openssl-rand-hex-32`），
  不要把真实密钥写进任何仓库文件。
