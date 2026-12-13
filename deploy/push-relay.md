# Nx Inbox 零正文移动端推送与中继部署说明

Nx Inbox 移动端坚持零正文隐私原则：无论是系统推送通道（APNs / FCM）还是自托管 UnifiedPush（ntfy），服务器发出的推送载荷上限为 512 字节，只包含事件名与资源 ID，绝不携带邮件主题、正文、发件人、收件人或访问令牌。

## 三种推送模式

| 模式 | 适用场景 | 服务端接口 | 隐私边界 |
| --- | --- | --- | --- |
| 无状态中继 (`relay`) | 需要熄屏唤醒的 iOS / Android 设备 | `PUT /api/mobile/push/subscription` (`apns_relay` / `fcm_relay`) | 经由 `NX_INBOX_PUSH_RELAY_URL` 转发 <= 512B 零正文 JSON |
| UnifiedPush (`unifiedpush`) | 完全去中心化自托管（推荐搭配自建 `ntfy`） | `PUT /api/mobile/push/subscription` (`unifiedpush`) | 实例直推你的 HTTPS `ntfy` 端点，不经过第三方中继 |
| 仅前台 SSE (`sse_only`) | 极简纯内网或不想注册任何推送令牌 | `DELETE /api/mobile/push/subscription` + `GET /api/mobile/events` | 仅前台长连接收事件，切入后台立即断开 |

## 环境变量

在服务端 `.env` 中按需配置：

```bash
# 可选：用于启用 apns_relay / fcm_relay 无状态中继转发（仅 HTTPS，生产禁内网 SSRF）
NX_INBOX_PUSH_RELAY_URL=https://push-relay.example.com/v1/deliver

# 可选：显式指定实例标识；未设置时由服务端自动生成并持久化到 SQLite
NX_INBOX_INSTANCE_ID=inst_my_company_mail
```

未配置 `NX_INBOX_PUSH_RELAY_URL` 时，`relay` 模式推送会跳过并返回 `relay_not_configured`，不会影响 `unifiedpush` 与前台 SSE。

## 零正文载荷格式

服务端向中继或 UnifiedPush 端点发送的 POST 请求体严格限制在 512 字节以内：

```json
{
  "v": 1,
  "instanceId": "inst_4f9b...",
  "event": "approval.requested",
  "resourceId": "drf_01J...",
  "expiresAt": "2026-12-13T10:30:00.000Z"
}
```

支持的事件类型：

- `draft.prepared`：AI 起草草稿进入发信闸门
- `approval.requested`：同事跨人审批请求（UnifiedPush 自动附带 `urgency: high` 请求头，且支持穿透夜间免打扰）
- `draft.expiring`：待确认草稿剩余不足 5 分钟提醒
- `mail.received`：新邮件到达唤醒（与 Webhook 共用 `MailWatcher` 监听连接）
- `push.test`：通过 `POST /api/mobile/push/test` 触发的通道连通性测试

## 自建无状态中继协议（Relay Contract）

若自建中继服务承载苹果 APNs 与谷歌 FCM 证书，Nx Inbox 服务端会向 `NX_INBOX_PUSH_RELAY_URL` 发起 `POST` 请求（禁止 3xx 重定向）：

- 请求头：
  - `Content-Type: application/json`
  - `X-Nx-Push-Transport`: `apns_relay` 或 `fcm_relay`
  - `X-Nx-Push-Token`: 客户端注册的原生 APNs / FCM 设备令牌
  - `X-Nx-Push-Event`: 事件名
- 请求体：上述 <= 512 字节的零正文 JSON。
- 响应约定：
  - `2xx`：投递成功，清除订阅历史错误。
  - `410 Gone`：代表设备令牌已失效，Nx Inbox 服务端自动删除该订阅并停止监听无需求邮箱。

## 自托管 UnifiedPush（ntfy）配置

1. 部署自建 `ntfy` 实例并启用 HTTPS 反向代理（服务端会执行与 Webhook 相同的公网 HTTPS 与 DNS 防 SSRF 校验）。
2. 在移动端「设置 -> 零正文推送与实时唤醒」选择 `UnifiedPush`。
3. 填入订阅端点（例如 `https://ntfy.example.com/nx-inbox-private-topic`），建议主题名使用高熵随机串。
4. 点击「保存并测试推送」，客户端将依次调用 `PUT /api/mobile/push/subscription` 与 `POST /api/mobile/push/test` 验证端到端投递。

## 应用内直连预览（`notify-preview`）

当用户在移动端关闭「纯零正文唤醒（Zero-Body）」开关时：

- Android 前台收到推送后，应用直接请求自己实例的 `GET /api/mobile/notify-preview?event=...&id=...&includeSubject=1`（仅携带 `X-Nx-Session` 请求头）。
- iOS 后台唤醒时，可由 [NotificationService.swift](../mobile/extensions/NotificationServiceExtension/NotificationService.swift) 从 App Group Keychain（`group.com.nxinbox.mobile`）读取当前实例地址与会话凭证直接回源拉取预览，并在 4 秒超时或离线时回退到安全的中文零正文兜底文案。
- 预览请求不会在服务端产生 `message_read` 审计记录，且主题预览上限为 60 字符。
