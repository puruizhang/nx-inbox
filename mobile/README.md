# Nx Inbox 移动端（Expo / React Native）

面向自托管 Nx Inbox 实例的移动客户端，聚焦两件核心事务：安全审核并放行 AI 起草的外发邮件（发信闸门），以及按零正文隐私原则实时接收新邮件与审批提醒。

## 架构与模块

- 入口与路由：`mobile/app/`（基于 Expo Router）
  - `_layout.tsx`：全局会话失效跳转、60 秒后台敏感内存缓存清理、前台 SSE 客户端生命周期、冷启动与点击通知深链跳转、零正文前台通知回源补全
  - `(tabs)/gate.tsx`：发信闸门队列、倒计时紧迫度、SSE 实时连接状态指示（`SSE 在线` / `重连中` / `SSE 离线`）
  - `(tabs)/inbox.tsx`：只读收件箱头列表与本地 SQLite 离线缓存
  - `(tabs)/settings.tsx`：多实例管理、桌面控制台边界、推送三模式配置（`relay` / `unifiedpush` / `sse_only`）、事件订阅与免打扰时段
  - `gate/[draftId].tsx`：草稿详情、占位符高亮、外域标签、生物识别确认与滑块发信
  - `mail/[id].tsx`：严格 CSP 沙箱读信（屏蔽远程图片与脚本）、附件下载、日历回复
- 推送与实时流：`mobile/src/push/`
  - `sse-client.ts`：`createSseFrameParser` 增量解析器与 `MobileSseClient`（XHR 增量读取、`2s -> 5s -> 15s -> 30s` 指数退避、切后台暂停/回前台重连）
  - `push-service.ts`：三模式订阅注册/注销、通知权限与 Android 渠道、前台零正文回源补全
  - `push-utils.ts`：零正文中文兜底文案、通知路由解析、UnifiedPush HTTPS 校验
- iOS 通知扩展模板：`mobile/extensions/NotificationServiceExtension/NotificationService.swift`
  - 使用 App Group Keychain（`group.com.nxinbox.mobile`）在 4 秒超时窗口内回源 `/api/mobile/notify-preview`，超时或开启 `zeroBodyOnly` 时回退零正文安全文案。

## 零正文隐私与前台 SSE

- 会话凭证仅保存在 `expo-secure-store`，移动端请求只发送 `X-Nx-Session` 请求头。
- 前台通过 `GET /api/mobile/events` 维持长连接；收到 `draft.prepared`、`approval.requested`、`draft.expiring` 或 `mail.received` 后即时失效并刷新对应 TanStack Query 缓存。
- 后台超过 60 秒自动清除草稿快照与正文详情内存缓存。
- 更多服务端与自建 `ntfy` / 中继部署细节见 [deploy/push-relay.md](../deploy/push-relay.md)。

## 本地校验与单测

在仓库根目录执行：

```bash
npm --prefix mobile run typecheck
npm --prefix mobile test
```

## 本地构建独立 Android Release APK（JDK 17 + Android SDK）

1. 确认本机已准备 JDK 17 与 Android SDK（含 Platform 35 与 Build Tools），导出环境变量：

```bash
export JAVA_HOME=/path/to/jdk17/Contents/Home
export ANDROID_HOME=$HOME/Library/Android/sdk
export ANDROID_SDK_ROOT=$ANDROID_HOME
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH"
```

2. 在 `mobile/` 目录执行 Android 原生工程预生成与 Release APK 打包：

```bash
cd mobile
CI=1 npx expo prebuild --platform android --clean
cd android
./gradlew assembleRelease --no-daemon
```

3. 产物位于 `mobile/android/app/build/outputs/apk/release/app-release.apk`。可用以下命令校验包名、版本与内置 JS Bundle：

```bash
$ANDROID_HOME/build-tools/36.0.0/aapt2 dump badging mobile/android/app/build/outputs/apk/release/app-release.apk | head -n 30
unzip -l mobile/android/app/build/outputs/apk/release/app-release.apk | grep -E 'classes\.dex|index\.android\.bundle'
```

正式上架或对外分发前，请在 `mobile/android/gradle.properties` 中替换为您自己的 Release 签名密钥库（不要提交 `.keystore` / `.jks` 到仓库）。
