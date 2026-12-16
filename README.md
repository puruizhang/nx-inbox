<div align="center">

# Nx Inbox

**面向 AI Agent 的自托管邮箱 MCP 中枢：AI 读信起草，人工确认发信**

统一连接 **IMAP/SMTP**、**Microsoft 365 / Outlook.com** 与 **Gmail API**，让 AI 安全读信、检索、整理与起草，而真正的外发永远经过你的审核与确认。

[![License: MIT](https://img.shields.io/badge/License-MIT-0f766e.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-2563eb.svg)](./deploy/mcp-api.md)
[![Vue 3](https://img.shields.io/badge/Frontend-Vue%203%20%2B%20TypeScript-42b883.svg)](./web)
[![Version](https://img.shields.io/badge/Version-0.9.1-475569.svg)](./CHANGELOG.md)

**简体中文** · [English](./README.en.md)

[核心特性](#-核心特性) · [界面预览](#-界面预览) · [系统架构](#-系统架构) · [快速开始](#-快速开始) · [接入 AI](#-接入-ai-客户端) · [Webhook 推送](#-新邮件-webhook-实时推送) · [安全设计](#-安全红线与隐私设计)

<br />

<img src="./docs/screenshots/inbox.png" alt="Nx Inbox 收件箱工作台" width="100%" />

</div>

---

## 为什么做 Nx Inbox

把真实邮箱直接交给 AI Agent 往往面临三个风险：凭据裸奔、误发不可撤回、不同邮箱协议各自为政。

**Nx Inbox** 在你的服务器本地运行一层受控网关：

- **AI 负责脏活累活**：列信、按正文或元数据检索、拉取会话上下文、整理归档、生成待发草稿和日历邀请回复。
- **人类掌握外发扳机**：个人与命名 API 令牌永远不包含 `send` 权限；任何邮件发出前都必须经过草稿快照、出站规则检查、收件人白名单与小时配额校验，并由登录会话人工勾选确认。
- **新邮件主动推给下游**：支持 IMAP IDLE 实时感知与加密签名 Webhook，可将新邮件事件主动推送给 Dify、n8n、飞书机器人或自建 Agent 编排系统。

---

## ✨ 核心特性

| 能力维度 | 说明 |
| --- | --- |
| **统一多协议接入** | 一个实例同时接入 **IMAP/SMTP**、**Microsoft Graph（Microsoft 365 / 个人 Outlook.com）** 与 **Gmail API**，支持多邮箱连接切换。 |
| **原生 MCP 服务** | 提供标准 Streamable HTTP `/mcp` 端点与 18 个受 Scope 约束的工具（12 个邮件收发/整理/草稿工具 + 6 个仅限个人访问令牌的邮箱连接管理工具），内置适用于任意 MCP 客户端与 Agent 的一键提示词、通用 JSON 配置与连接参数。 |
| **人工确认发送闸门** | 默认开启 `NX_INBOX_SEND_DRY_RUN=true` 干跑；真实发送前强制校验空正文、残留占位符、10 分钟重复发送、声称附件却漏传、收件人白名单、小时配额及幂等单次提交。 |
| **实时 Webhook 推送** | IMAP 采用 **IMAP IDLE 实时监听 + 60 秒兜底对账**，Graph/Gmail 采用 30 秒轻量轮询；SQLite 水位去重防历史刷爆与重启重推；公网 HTTPS + DNS 防 SSRF + HMAC-SHA256 签名。 |
| **细粒度权限与跨人审批** | 支持 `member` / `approver` / `admin` 角色、邮箱级授权矩阵（`read`/`draft`/`organize`/`confirm`）、跨人待审批队列，以及按邮箱绑定的命名访问令牌。 |
| **隐私优先与零正文审计** | 用户邮箱凭据与 Webhook 密钥使用 **AES-256-GCM** 加密存储；SQLite 审计日志与投递日志仅记录动作、身份、耗时与原因码，不落盘邮件正文、主题或明文密钥。 |
| **现代 Web 工作台** | 内置 Vue 3 响应式工作台，支持文件夹视图、草稿闸门、审批流、Webhook 可视化管理与内置交互式图文使用说明（`/help/guide`）。 |

---

## 📸 界面预览

### 一键接入 AI 客户端（`/help/ai`）

内置已自动填入当前站点地址与个人令牌的提示词主焦卡，并提供「JSON 配置」与「表单 / 连接参数」两种通用远程 MCP 接入指引。

<img src="./docs/screenshots/ai-guide.png" alt="在 AI 里使用引导页" width="100%" />

### 新邮件 Webhook 可视化管理（`/settings/webhooks`）

可视化配置回调地址、订阅事件、监听邮箱范围、按需附带主题或纯文本载荷，支持一键测试 Ping、密钥轮换与最近 30 条投递元数据追踪。

<img src="./docs/screenshots/webhooks.png" alt="Webhook 管理页" width="100%" />

---

## 🏗 系统架构

<img src="./docs/architecture.png" alt="Nx Inbox 系统架构图" width="100%" />

<details>
<summary>查看纯文本 Mermaid 架构源码</summary>

```mermaid
flowchart LR
  subgraph Clients["客户端与下游系统"]
    AI["AI Agents\n(MCP 客户端 / IDE / CLI / Agent)"]
    Web["Web 浏览器\n(登录会话 + 审批确认)"]
    HookTarget["外部 Webhook 接收端\n(Dify / n8n / 自建服务)"]
  end

  subgraph Core["Nx Inbox 服务 (Node.js 20 + TypeScript + Vue 3)"]
    MCP["Streamable HTTP /mcp\n(18 个受 Scope 约束工具)"]
    API["REST API & Web 工作台\n(草稿闸门 / 审批 / 策略 / Webhook)"]
    Guard["发送闸门与出站守卫\n(占位符 / 白名单 / 配额 / 幂等)"]
    Watcher["混合新邮件监听\n(IMAP IDLE + 兜底对账 / OAuth 轮询)"]
    Store[("SQLite\nAES-256-GCM 凭据 · 水位去重 · 仅元数据审计")]
  end

  subgraph Providers["上游邮箱服务"]
    IMAP["IMAP / SMTP"]
    MS["Microsoft Graph\n(M365 / Outlook.com)"]
    GM["Gmail API"]
  end

  AI -->|Bearer Token| MCP
  Web -->|HttpOnly Session Cookie| API
  MCP --> Guard
  API --> Guard
  Guard --> IMAP & MS & GM
  MCP --> Store
  API --> Store
  Watcher -->|IDLE / Poll| IMAP & MS & GM
  Watcher --> Store
  Watcher -->|HTTPS + HMAC-SHA256| HookTarget
```

</details>

---

## 🚀 快速开始

### 方式一：Docker Compose 部署（推荐）

容器默认仅绑定宿主 `127.0.0.1:18000`，建议前端搭配 Nginx / Caddy 反代并开启 HTTPS。

```bash
git clone https://github.com/puruizhang/nx-inbox.git
cd nx-inbox/deploy

cp .env.example .env
cp config.example.yaml config.yaml
chmod 600 .env config.yaml
```

编辑 `deploy/.env`，生成并填入必要密钥：

```bash
# 生成 32 字节随机十六进制密钥（用于 Token 与 AES-256-GCM 凭据加密）
openssl rand -hex 32
```

重点配置以下变量（完整说明见 [`deploy/.env.example`](./deploy/.env.example)）：

- `NX_INBOX_API_TOKEN`：服务级只读/草稿/整理令牌
- `NX_INBOX_SEND_TOKEN`：独立的发送确认服务令牌（需与上一项不同）
- `NX_INBOX_CREDENTIALS_KEY`：32 字节 hex 或 base64 密钥，用于加密自连邮箱凭据与 Webhook 密钥
- `NX_INBOX_OPEN_REGISTRATION=true`：首次初始化管理员账号时可临时开启（空库首个注册用户自动成为 `admin`，建完后建议关闭）

构建并启动：

```bash
# 默认以 /nx-inbox/ 前缀构建
docker compose up -d --build

# 如需部署在独立域名根路径（例如 https://inbox.example.com/），构建时传入 VITE_BASE=/
# docker build --build-arg VITE_BASE=/ -t nx-inbox:local ..
# docker compose up -d --no-build

# 健康检查
curl -sS http://127.0.0.1:18000/health
```

> 🇨🇳 中国大陆服务器构建镜像时，可通过构建参数切换镜像源加速：
> `--build-arg ALPINE_MIRROR=mirrors.tuna.tsinghua.edu.cn --build-arg NPM_REGISTRY=https://registry.npmmirror.com`

---

### 方式二：本地源码运行

需要 **Node.js 20+**。

```bash
# 1. 安装依赖
npm ci
npm --prefix web ci

# 2. 类型检查与全量测试（后端 + 前端）
npm run typecheck
npm test

# 3. 构建后端与前端
npm run build
npm --prefix web run build

# 4. 启动服务（监听 0.0.0.0:8000）
NX_INBOX_API_TOKEN=local-reader \
NX_INBOX_SEND_TOKEN=local-sender \
NX_INBOX_AUTH_PATH=./data/accounts.sqlite \
NX_INBOX_AUDIT_PATH=./data/audit.sqlite \
NX_INBOX_CREDENTIALS_KEY=$(openssl rand -hex 32) \
  npm start
```

开发联调模式：终端一运行 `npm run dev`，终端二运行 `npm --prefix web run dev`。

---

## 🤖 接入 AI 客户端

登录后打开侧边栏 **帮助 → 在 AI 里使用**（`/help/ai`），即可复制已预填个人令牌的提示词或 `mcp.json`：

```json
{
  "mcpServers": {
    "Nx Inbox": {
      "url": "https://inbox.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <你的个人或命名访问令牌>"
      }
    }
  }
}
```

### MCP 工具一览

| 工具名 | 所需 Scope | 说明 |
| --- | --- | --- |
| `list_mailboxes` | `read` | 列出当前账号有权限访问的邮箱连接与文件夹 |
| `search` | `read` | 按主题/发件人检索；设置 `includeBody: true` 时可匹配纯文本正文 |
| `read` | `read` | 读取单封邮件纯文本正文与附件元数据（不返回原始 HTML 或附件字节） |
| `download_attachment` | `read` | 下载不超过 10 MB 的附件内容 |
| `list_thread` | `read` | 获取同一会话链路的邮件摘要 |
| `prepare_draft` | `draft` | 创建服务端草稿快照（支持附件与 `idempotency_key`，30 分钟过期） |
| `get_draft` | `draft` | 查看草稿快照与元数据 |
| `prepare_calendar_reply` | `draft` | 为日历邀请生成 `accept` / `decline` / `tentative` 待确认草稿 |
| `organize` | `organize` | 标记已读、星标、归档、移入垃圾箱或移动文件夹（不提供永久删除） |
| `claim_messages` / `complete_claim` | `read` | 多消费者租约领取与完成，避免多个 Agent 重复处理同一封邮件 |
| `send` | `send` | 仅对拥有 `send` scope 的独立服务令牌可见，且强制 `confirmed: true` |
| `list_mailbox_connections` | 个人访问令牌 | 列出本人的 IMAP 与 OAuth 邮箱连接状态、SMTP 状态及 OAuth 可用性（不返回密码或密钥） |
| `connect_imap_mailbox` | 个人访问令牌 | 连接并验证新的 IMAP 邮箱（支持密码与授权码，可选配置 SMTP） |
| `update_imap_mailbox` | 个人访问令牌 | 更新已有 IMAP 邮箱主机、端口、账号、密码或 SMTP 配置并重新探测 |
| `start_oauth_connect` | 个人访问令牌 | 为 `google` / `microsoft` / `outlook` 生成 OAuth 授权链接 |
| `set_mailbox_enabled` | 个人访问令牌 | 启用或停用本人的 IMAP / OAuth 邮箱连接 |
| `delete_mailbox_connection` | 个人访问令牌 | 删除本人的 IMAP / OAuth 邮箱连接（强制 `confirmed: true`） |

> 完整 MCP / REST 路径、Scope 矩阵与错误码见 [`deploy/mcp-api.md`](./deploy/mcp-api.md)。

---

## 🔔 新邮件 Webhook 实时推送

通过 Web 页面 **设置 → Webhook**（`/settings/webhooks`，仅浏览器登录会话可访问，拒绝 Bearer Token）即可配置：

- **订阅事件**：`mail.received`（新邮件到达）、`draft.rejected`、`send.dry_run`、`send.submitted`、`send.failed`。
- **载荷隐私控制**：`mail.received` 默认仅发送元数据（事件、时间、邮箱/连接/消息 ID、发件人、接收时间、是否有附件）；可按单条 Webhook 勾选附带主题或纯文本正文（上限 8192 字符，且绝不写入投递日志）。
- **投递与安全机制**：
  - 仅允许公网 `https://` 地址，保存与发包前均做 DNS 解析校验，拦截环回、内网、链路本地、云元数据及 IPv4 映射 IPv6 地址。
  - 禁用 HTTP 30x 自动跳转，防止跳转绕过 SSRF 检查。
  - 网络错误 / `429` / `5xx` 最多重试 3 次（0s → 5s → 20s），`4xx` / `3xx` 不重试。

### 接收端签名校验示例（Node.js）

每次请求携带 `X-Nx-Inbox-Event`、`X-Nx-Inbox-Delivery`、`X-Nx-Inbox-Timestamp` 与 `X-Nx-Inbox-Signature`（格式为 `v1=<hex>`）：

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifySignature(rawBody, timestamp, signatureHeader, secret) {
  const expected =
    "v1=" +
    createHmac("sha256", secret)
      .update(`${timestamp}.${rawBody}`)
      .digest("hex");
  const a = Buffer.from(signatureHeader || "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

---

## ⚙️ 常用环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `NX_INBOX_SEND_DRY_RUN` | `true` | 为 `true` 时发信确认只做干跑，不真实投递 |
| `NX_INBOX_SEND_HOURLY_LIMIT` | `20` | 实例级每小时发信配额（可在 Web「发送策略」按连接覆写） |
| `NX_INBOX_CREDENTIALS_KEY` | 无 | 32 字节 hex/base64，AES-256-GCM 加密自连邮箱与 Webhook 密钥 |
| `NX_INBOX_AUTH_PATH` | `/var/lib/nx-inbox/accounts.sqlite` | 账号、连接、草稿、Webhook 与水位去重数据库路径 |
| `NX_INBOX_AUDIT_PATH` | `/var/lib/nx-inbox/audit.sqlite` | 仅元数据审计日志数据库路径 |
| `NX_INBOX_CACHE_PATH` | `$(dirname NX_INBOX_AUTH_PATH)/mail-cache.sqlite` | 可选：SQLite 邮件缓存路径；设为 `off` 或 `disabled` 可关闭缓存 |
| `NX_INBOX_PUBLIC_BASE` | `/nx-inbox` | 站点访问前缀（根域名部署时设为 `/`） |
| `NX_INBOX_TRUST_PROXY` | `false` | 置于可信反向代理后设为 `true`，从 `X-Forwarded-For` / `X-Real-IP` 读取真实 IP 用于限流 |
| `NX_INBOX_COOKIE_SECURE` | `false` | 经 HTTPS 反代部署时建议设为 `true` |
| `NX_INBOX_OPEN_REGISTRATION` | `false` | 是否允许自助注册（生产初始化完管理员后建议保持 `false`） |
| `GOOGLE_CLIENT_ID` / `SECRET` / `REDIRECT_URI` | 无 | 可选：自建 Google OAuth 应用以接入 Gmail API |
| `MS_CLIENT_ID` / `SECRET` / `REDIRECT_URI` / `MS_TENANT` | 无 | 可选：自建 Microsoft Entra 应用以接入 M365 / Outlook.com |
| `CLAMAV_HOST` / `CLAMAV_PORT` | 无 | 可选：接入 ClamAV 扫描入站附件 |
| `NX_INBOX_LLM_REVIEW` | `false` | 可选：启用 OpenAI 兼容模型做外发草稿离题审校 |
| `NX_INBOX_LLM_REVIEW_FAIL_OPEN` | `false` | 可选：LLM 出站审校启用但服务不可用时是否放行（默认拦截并返回 503） |
| `NX_INBOX_PUSH_RELAY_URL` | 无 | 可选：移动端 `apns_relay` / `fcm_relay` 零正文推送中继 HTTPS 地址 |

---

## 🛡️ 安全红线与隐私设计

- **永不直接发信**：个人访问令牌与命名访问令牌均不包含 `send`；所有真实发送必须先落草稿，并通过发送闸门与人工确认。
- **零正文审计**：审计库与 Webhook 投递记录只存动作、操作者、状态码、耗时与原因码，不存邮件正文、主题、令牌或密码。
- **密钥不进仓库与镜像**：生产密钥与 OAuth 凭据仅通过环境变量或只读卷挂载，严禁提交 `deploy/.env` 与 `deploy/config.yaml`。
- **多租户与会话边界**：发送策略、审批队列、跨人审批与 Webhook 管理接口强制浏览器会话鉴权，拒绝任何 Bearer Token 调用。

---

## 📚 更多文档

- [MCP 工具与 REST API 参考](./deploy/mcp-api.md)
- [私有化部署与运维指南](./deploy/README.md)
- [变更记录 (CHANGELOG)](./CHANGELOG.md)

---

## 📄 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
