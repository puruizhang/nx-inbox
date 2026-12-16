# Nx Inbox 私有化部署（Docker Compose）

单机 Compose 从仓库根目录的 `Dockerfile` 构建正式 TypeScript API 与 Web 页面，默认镜像为 `nx-inbox:local`，包含密钥外置、健康检查和 env/config 模板。

**不托管客户生产密钥。** `stub-api` 仅保留为参考实现，不是正式镜像构建目标。

## 文件

| 文件 | 用途 |
|------|------|
| `docker-compose.yml` | 单个 api 服务（v0 没有 watcher/观察者） |
| `.env.example` | 复制为 `.env`，`chmod 600` |
| `config.example.yaml` | 复制为 `config.yaml`，`chmod 600`；无明文密钥 |
| `stub-api/` | 骨架期参考实现；**不是镜像构建目标** |
| `operations.md` | 备份/恢复与 TLS 反代运维说明 |
| `push-relay.md` | 移动端零正文推送与自建中继说明 |
| `backup.sh` / `restore.sh` | SQLite 在线备份与校验恢复脚本（已打包至镜像 `/app/deploy/`） |
| `mcp-api.md` | MCP 工具、REST 路径与 scope 矩阵参考 |
| `mail-providers.md` | QQ / 163 / 企业邮连接样例 |

## 快速冒烟（本机）

```bash
cd deploy
cp .env.example .env && cp config.example.yaml config.yaml
chmod 600 .env config.yaml
# 首次启动前务必生成并填入 .env：
#   1) NX_INBOX_API_TOKEN / NX_INBOX_SEND_TOKEN（两个必须不同的随机值）
#   2) NX_INBOX_CREDENTIALS_KEY（必填 32 字节密钥，用于加密邮箱凭据、草稿正文、Webhook 与推送订阅）
# 生成 32 字节随机十六进制密钥：
# openssl rand -hex 32
docker compose up -d --build
curl -sS http://127.0.0.1:18000/health
docker compose ps
```

健康期望：`{"ok":true,...}`。不注入 IMAP 环境变量时保持 stub。

## 密钥约定

- **首次启动前必须配置 `NX_INBOX_CREDENTIALS_KEY`**（`openssl rand -hex 32` 生成 64 位十六进制或 32 字节 base64）；缺少该密钥时，用户个人访问令牌、自连邮箱凭据、草稿存储、Webhook 与移动端推送均无法使用
- IMAP/SMTP/OAuth/API token **只**在 `.env` 或客户密钥管理
- 真实 IMAP 使用 `NX_INBOX_IMAP_HOST` / `NX_INBOX_IMAP_USER` / `NX_INBOX_IMAP_PASS`（兼容无前缀别名），通过 Compose `env_file` 注入；用户自连邮箱可另存 SMTP 配置；生产/预发环境由运维挂载，开发机不提交 `.env`
- `config.yaml` 只做启动守卫引用 env 名与 scope；只读挂载进容器，明文机密会让启动失败
- 发信：草稿 + 人工在确认页勾选 `confirmed: true` 才会提交；个人访问令牌不能发信；配额与发件人校验在真实提交前生效
- 注册默认关闭；仅测试/预发环境可设 `NX_INBOX_OPEN_REGISTRATION=true`、`NX_INBOX_REQUIRE_EMAIL_VERIFICATION=true`、`NX_INBOX_SIGNUP_MODE=test`，测试码仅返回当前请求，不发邮件；非 test 模式验证信走 `SMTP_*` 系统 SMTP
- 运维不代持、不入库客户生产密钥

## 后续

1. 使用客户自持的 IMAP/SMTP 和 OAuth 应用，在客户真实租户验证读信、草稿、人工确认及已发送副本。
2. 在客户 VPC 演练 Compose 启停、TLS 反代和备份恢复，记录健康检查与恢复证据。
3. 上述外部环境验收尚需客户配合；本地自动化测试与构建不替代客户实机演练，不作对外上线承诺。
