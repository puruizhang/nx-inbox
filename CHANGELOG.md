# Changelog

## 0.9.1

- 前端 UI 依据 Modern Web Guidance 重新设计：建立 `light-dark()` 语义化亮/暗双色系统、防 FOUC `<meta name="color-scheme">` 初始化与两态主题切换；暗色模式下外部 HTML 邮件正文保留独立亮色纸面。
- 顶栏邮箱切换菜单升级为原生 Top-Layer `popover="auto"` 与 CSS Anchor Positioning；主工作区引入容器查询、`scrollbar-gutter: stable`、`overscroll-behavior: contain`、原生滚动条定制与高对比度/减弱动效适配。
- 全站表单拦截原生悬浮校验气泡，改为输入框正下方行内错误提示与无障碍状态同步（`aria-invalid` / `aria-describedby` / live region），并补齐登录、注册、找回密码、验证与连接页的 `autocomplete` 与密码显隐切换。
- 登录与认证页升级为科技感动感中枢界面：新增磨砂玻璃表单卡、顶部聚焦流光、按钮扫光、右侧指针交互坐标网格显影、双轨脉冲核心以及多协议邮箱 → MCP 中枢 → 人工闸门动态 SVG 信号拓扑图。

## 0.9.0

v0 交付（只写已交付的行为）：

- 发送策略页面：管理员会话可配置 dry-run 覆盖、连接配额和实例/连接收件人白名单；
  To/Cc/Bcc 均校验，未命中返回 `recipient_not_allowlisted`，干跑同样拦截。
- 命名访问令牌绑定指定邮箱，分 `readonly` / `draft` / `organize` 三档，绝不授予 `send`；
  明文只展示一次，可单独吊销。草稿、审计与领取操作均受绑定范围限制。
- 成员角色与邮箱授权矩阵、跨人审批队列：有 `confirm` 权限的登录会话可确认或带原因码拒绝；
  Bearer 不能访问发送策略或执行跨人审批，返回 `session_required`。
- 安全加固：移除隐式 `dev-token`，静态资源阻止路径穿越及目录外符号链接；
  畸形请求有明确错误响应，读信 HTML 过滤危险内容；OAuth 整理严格校验真实连接与邮箱授权。
  发送重复检测、共享邮箱配额与草稿绑定范围收紧，单个断连邮箱不阻塞其他正常连接。
- 空库首个注册用户自动成为管理员；验证邮件发送失败回滚后，下一次有效注册仍可初始化管理员。
- 可选 SMTP 端口留空默认 465，非法端口返回 400；OAuth 连接纳入账号状态、启停、吊销与命名令牌绑定页面。
- REST 与 MCP 读信保留 ClamAV 附件扫描结果及威胁签名；恢复脚本自动创建独立审计库的父目录。
- 文档与部署模板统一使用正式 TypeScript 镜像 `nx-inbox:local`，真实发送仍默认 dry-run。
- IMAP 会话加问候与套接字超时，停滞连接快速失败并释放并发名额。
- IMAP 搜索信封一次批量取回，大文件夹搜索不再逐封串行往返。
- 已发送副本按提交的 Message-ID 查重：对会把 SMTP 提交自动存入已发送的
  服务器，跳过本地副本，避免同一封邮件出现两份；查重失败回退为照常
  APPEND，不阻断发送。
- 待确认队列：`GET /api/mail/drafts` 按本人、状态、邮箱列出，不返回正文、
  不另存正文；页面 `/mail/drafts`，侧栏入口「待确认」。
- 出站规则：空正文、残留占位符、10 分钟内完全重复，以及声称有附件但草稿
  没有附件。拦截不提交、不占配额，审计只记原因码。
- 草稿可带附件，确认后随 SMTP 或 Graph `sendMail` 一次提交。确认页只展示
  附件名。单个附件 10 MB，合计 20 MB。
- 附件可下载，超过 10 MB 不提供字节；审计不记录文件内容。
- 搜索可选择逐封匹配正文。读信页渲染消毒后的 HTML，MCP `read` 仍只给纯文本。
- 整理增加星标、取消星标和移到任意文件夹，仍然没有永久删除。
- 可以转发，并按会话拉出一串邮件。
- 侧栏列出当前连接的文件夹，顶栏只切换连接。
- IMAP 认证失败时提示授权码、端口 993 和完整邮箱用户名，不预填厂商主机名。
- `/admin` 改为只读审计列表并在侧栏给出入口。普通用户只能看自己的记录，
  不展示正文、主题、令牌、密码。
- Gmail / Google Workspace OAuth：列信、读信、整理、经人审后用 Gmail API 发送。
  未配置 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_REDIRECT_URI` 时，
  连接页说明缺项，不永久禁用。真实 Google 租户要等客户自己的应用凭据；
  自动化测试使用本地替身。
- 个人 Outlook.com 使用 `consumers` 授权端点，与 Microsoft 365 的 `organizations`
  （或 `MS_TENANT`）分开。
- 可选签名 webhook：草稿拒绝、dry-run、提交成功、提交失败。载荷不含正文、主题、
  令牌、密码。未同时配置 `WEBHOOK_URL` 与 `WEBHOOK_SECRET` 时不推送。
- 收件 `claim` / `complete`：按 consumer 租约，多个消费者不会同时领到同一封未过期邮件。
- 入站附件可选 ClamAV（`CLAMAV_HOST`）。不配置扫描器时读信行为不变，也不要求安装杀毒服务。
- 可选 LLM 出站审校，默认关闭。`NX_INBOX_LLM_REVIEW` 不是 `true`，或地址、密钥、模型不齐时不调用。
- 日历邀请：从 IMAP / Graph / Gmail 能读到的 `text/calendar` 解析，回复生成待确认草稿，
  确认后才以 iMIP REPLY 提交。不额外申请日历写权限。

## 0.1.0

v0 骨架与交付中的行为记录（只写已交付的行为）：

- 私有化单机部署骨架：Docker Compose 单 api 服务、健康检查 `/health`、
  密钥外置 `.env` + `config.yaml`（配置文件只做启动守卫）。
- 账号体系：开放注册开关、密码登录、邮箱验证（test 模式验证码仅随响应返回；
  非 test 模式验证信/重置信走系统 SMTP）、找回密码、会话失效。
- 邮箱连接：IMAP 手工连接（含可选 SMTP 发送通道，密码加密存储）、启停、
  吊销、连接状态展示、同一地址折叠与重复连接拒绝。
- Microsoft 365 OAuth（读路径）：授权码流程、刷新令牌加密入库、列箱/搜索/
  读信；Gmail 保持显式 stub。
- Agent 接口：MCP Streamable HTTP + REST；工具集 `list_mailboxes`、`search`、
  `read`、`prepare_draft`、`get_draft`、`organize`、受控 `send`；
  `tools/list` 按 scope 过滤。
- 发信闸门：草稿落 SQLite（正文 AES-256-GCM 加密、30 分钟过期、幂等键冲突
  检测、重启后可确认）；发送必须经确认页勾选 `confirmed: true`；默认
  dry-run；小时配额、发件人校验、单次提交（重复确认返回原
  `providerMessageId`）；个人访问令牌不能发信。
- IMAP 整理：标已读、归档、垃圾箱（文件夹查找顺序 + 连接级覆盖），无删除。
- 审计：账号库与审计库分开；动作名固定（读信、写草稿、拒绝、干跑、发送、
  发送拒绝、整理）；审计不含正文、主题、令牌、密码。
- CI：typecheck、后端测试、前端构建、镜像构建。
- 交付文档：运维（备份/恢复、TLS 反代）、MCP/REST 参考、邮箱样例。
