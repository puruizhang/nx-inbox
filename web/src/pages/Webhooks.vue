<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, type Mailbox } from "../api";
import { isAdmin } from "../session";

type WebhookItem = {
  id: string;
  name: string;
  url: string;
  events: string[];
  mailboxIds: string[];
  includeSubject: boolean;
  includeText: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

type DeliveryItem = {
  id: string;
  webhookId: string;
  webhookName: string;
  event: string;
  mailboxId: string | null;
  messageId: string | null;
  draftId: string | null;
  status: "ok" | "failed";
  httpStatus: number | null;
  attempts: number;
  durationMs: number;
  errorCode: string | null;
  createdAt: string;
};

const EVENT_OPTIONS: Array<{ value: string; label: string; hint: string }> = [
  { value: "mail.received", label: "新邮件到达 (mail.received)", hint: "IMAP 支持 IDLE 秒级推送 + 60 秒兜底，OAuth 30 秒轮询" },
  { value: "draft.rejected", label: "草稿被废弃 (draft.rejected)", hint: "草稿在确认页或审批流被驳回" },
  { value: "send.dry_run", label: "干跑发送 (send.dry_run)", hint: "dry-run 开启时的确认模拟提交" },
  { value: "send.submitted", label: "发信成功 (send.submitted)", hint: "人工确认后成功提交给上游邮局" },
  { value: "send.failed", label: "发信失败 (send.failed)", hint: "上游投递报错，草稿恢复待确认" },
];

const EVENT_LABELS: Record<string, string> = {
  "mail.received": "新邮件到达",
  "draft.rejected": "草稿废弃",
  "send.dry_run": "干跑发送",
  "send.submitted": "发信成功",
  "send.failed": "发信失败",
  "webhook.test": "测试推送",
};

type MailboxOption = Pick<Mailbox, "id" | "address"> & { shared?: boolean };
const webhooks = ref<WebhookItem[]>([]);
const deliveries = ref<DeliveryItem[]>([]);
const mailboxes = ref<MailboxOption[]>([]);

const editingId = ref<string | null>(null);
const name = ref("");
const url = ref("");
const customSecret = ref("");
const selectedEvents = ref<string[]>(["mail.received"]);
const selectedMailboxes = ref<string[]>([]);
const includeSubject = ref(false);
const includeText = ref(false);

const saving = ref(false);
const testingId = ref<string | null>(null);
const revealedSecret = ref("");
const error = ref("");
const notice = ref("");

function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

function mailboxLabel(id: string) {
  const box = mailboxes.value.find((item) => item.id === id);
  if (!box) return id;
  return box.shared ? `${box.address}（共享）` : box.address;
}

function payloadLabel(hook: WebhookItem) {
  if (hook.includeText && hook.includeSubject) return "元数据 + 主题 + 正文";
  if (hook.includeText) return "元数据 + 正文";
  if (hook.includeSubject) return "元数据 + 主题";
  return "仅元数据";
}

function resetForm() {
  editingId.value = null;
  name.value = "";
  url.value = "";
  customSecret.value = "";
  selectedEvents.value = ["mail.received"];
  selectedMailboxes.value = [];
  includeSubject.value = false;
  includeText.value = false;
}

function startEdit(hook: WebhookItem) {
  editingId.value = hook.id;
  name.value = hook.name;
  url.value = hook.url;
  customSecret.value = "";
  selectedEvents.value = [...hook.events];
  selectedMailboxes.value = [...hook.mailboxIds];
  includeSubject.value = hook.includeSubject;
  includeText.value = hook.includeText;
  error.value = "";
  notice.value = "";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function load() {
  const [hookResult, mailboxResult] = await Promise.all([
    api<{ webhooks: WebhookItem[]; deliveries: DeliveryItem[] }>("/api/account/webhooks"),
    api<{ mailboxes: MailboxOption[]; oauth?: MailboxOption[]; shared?: MailboxOption[] }>("/api/account/mailboxes"),
  ]);
  webhooks.value = hookResult.webhooks;
  deliveries.value = hookResult.deliveries;
  const combined = [
    ...mailboxResult.mailboxes,
    ...(mailboxResult.oauth ?? []),
    ...(mailboxResult.shared ?? []).map((item) => ({ ...item, shared: true })),
  ];
  const seen = new Set<string>();
  mailboxes.value = combined.filter((box) => {
    if (!box.id || seen.has(box.id)) return false;
    seen.add(box.id);
    return true;
  });
}

async function saveWebhook() {
  if (saving.value) return;
  saving.value = true;
  error.value = "";
  notice.value = "";
  try {
    if (editingId.value) {
      await api(`/api/account/webhooks/${encodeURIComponent(editingId.value)}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: name.value,
          url: url.value,
          events: selectedEvents.value,
          mailboxIds: selectedMailboxes.value,
          includeSubject: includeSubject.value,
          includeText: includeText.value,
        }),
      });
      notice.value = "Webhook 配置已更新";
      resetForm();
    } else {
      const created = await api<{ webhook: WebhookItem; secret: string }>("/api/account/webhooks", {
        method: "POST",
        body: JSON.stringify({
          name: name.value,
          url: url.value,
          secret: customSecret.value || undefined,
          events: selectedEvents.value,
          mailboxIds: selectedMailboxes.value,
          includeSubject: includeSubject.value,
          includeText: includeText.value,
        }),
      });
      revealedSecret.value = created.secret;
      notice.value = "Webhook 已创建，首次监听只建立基线，不会补推历史旧邮件";
      resetForm();
    }
    await load();
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    saving.value = false;
  }
}

async function toggleEnabled(hook: WebhookItem) {
  error.value = "";
  notice.value = "";
  try {
    await api(`/api/account/webhooks/${encodeURIComponent(hook.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: !hook.enabled }),
    });
    notice.value = hook.enabled ? `已停用「${hook.name}」` : `已启用「${hook.name}」`;
    await load();
  } catch (exception) {
    error.value = (exception as Error).message;
  }
}

async function rotateSecret(hook: WebhookItem) {
  if (!confirm(`重置「${hook.name}」的签名密钥？旧密钥会立即失效。`)) return;
  error.value = "";
  notice.value = "";
  try {
    const result = await api<{ ok: boolean; secret: string }>(
      `/api/account/webhooks/${encodeURIComponent(hook.id)}/rotate-secret`,
      { method: "POST", body: "{}" },
    );
    revealedSecret.value = result.secret;
    notice.value = `已重置「${hook.name}」的签名密钥，请立即复制保存`;
  } catch (exception) {
    error.value = (exception as Error).message;
  }
}

async function sendTest(hook: WebhookItem) {
  if (testingId.value) return;
  testingId.value = hook.id;
  error.value = "";
  notice.value = "";
  try {
    const result = await api<{ ok: boolean; delivery: DeliveryItem }>(
      `/api/account/webhooks/${encodeURIComponent(hook.id)}/test`,
      { method: "POST", body: "{}" },
    );
    if (result.ok) {
      notice.value = `测试推送成功（HTTP ${result.delivery.httpStatus} · ${result.delivery.durationMs} ms）`;
    } else {
      error.value = `测试推送失败：${result.delivery.errorCode ?? "未知错误"}${result.delivery.httpStatus ? ` (HTTP ${result.delivery.httpStatus})` : ""}`;
    }
    await load();
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    testingId.value = null;
  }
}

async function removeWebhook(hook: WebhookItem) {
  if (!confirm(`确认删除 Webhook「${hook.name}」？`)) return;
  error.value = "";
  notice.value = "";
  try {
    await api(`/api/account/webhooks/${encodeURIComponent(hook.id)}`, { method: "DELETE" });
    if (editingId.value === hook.id) resetForm();
    notice.value = `已删除「${hook.name}」`;
    await load();
  } catch (exception) {
    error.value = (exception as Error).message;
  }
}

async function copySecret() {
  if (!revealedSecret.value) return;
  await navigator.clipboard.writeText(revealedSecret.value).catch(() => undefined);
  notice.value = "签名密钥已复制";
}

onMounted(() => {
  load().catch((exception: Error) => {
    error.value = exception.message;
  });
});
</script>

<template>
  <div class="page-head">
    <div>
      <h1>Webhook 推送</h1>
      <p>有新邮件到达时主动推送给外部程序（如 Dify、n8n 或自建服务）。IMAP 使用 IDLE 秒级推送加 60 秒兜底对账，OAuth 每 30 秒轻量轮询；仅允许公网 HTTPS，禁止内网地址与自动跳转。</p>
    </div>
    <button class="secondary" type="button" @click="load">刷新记录</button>
  </div>

  <nav class="settings-nav">
    <router-link to="/settings/mailboxes">邮箱连接</router-link>
    <router-link to="/settings/tokens">访问令牌</router-link>
    <router-link to="/settings/webhooks">Webhook</router-link>
    <router-link to="/settings/devices">移动设备</router-link>
    <router-link v-if="isAdmin" to="/settings/send">发送策略</router-link>
    <router-link v-if="isAdmin" to="/settings/members">成员</router-link>
  </nav>

  <p v-if="error" class="error">{{ error }}</p>
  <p v-if="notice" class="webhook-notice" role="status">{{ notice }}</p>

  <section v-if="revealedSecret" class="token-once">
    <b>签名密钥只展示一次，请立即复制保存。离开或刷新后无法再次查看。</b>
    <code>{{ revealedSecret }}</code>
    <div class="actions">
      <button class="secondary" type="button" @click="copySecret">复制密钥</button>
      <button class="secondary" type="button" @click="revealedSecret = ''">我已保存</button>
    </div>
  </section>

  <form class="policy-block" @submit.prevent="saveWebhook">
    <h2>{{ editingId ? "编辑 Webhook" : "新建 Webhook" }}</h2>
    <div class="webhook-form-grid">
      <label class="stack-field">
        名称
        <input v-model="name" required maxlength="64" placeholder="例如 Dify 新邮件触发器" />
      </label>
      <label class="stack-field">
        公网回调地址（仅限 https://）
        <input v-model="url" type="url" required placeholder="https://hooks.example.com/nx-inbox" />
      </label>
    </div>

    <label v-if="!editingId" class="stack-field">
      签名密钥（可选，留空自动生成 48 位随机密钥）
      <input v-model="customSecret" minlength="12" maxlength="128" placeholder="留空自动生成 whsec_..." />
    </label>

    <fieldset class="stack-field">
      <legend>订阅事件</legend>
      <div class="webhook-check-grid">
        <label v-for="item in EVENT_OPTIONS" :key="item.value" class="confirm webhook-option">
          <input v-model="selectedEvents" type="checkbox" :value="item.value" />
          <span><b>{{ item.label }}</b><small>{{ item.hint }}</small></span>
        </label>
      </div>
    </fieldset>

    <fieldset class="stack-field">
      <legend>监听邮箱范围（全部不勾选 = 监听当前账号全部已启用邮箱）</legend>
      <label v-for="box in mailboxes" :key="box.id" class="confirm">
        <input v-model="selectedMailboxes" type="checkbox" :value="box.id" />{{ box.address }}<span v-if="box.shared" class="badge tone-slate">共享</span>
      </label>
      <p v-if="!mailboxes.length" class="page-note">尚未连接邮箱；连上邮箱后将自动开始监听。</p>
    </fieldset>

    <fieldset class="stack-field">
      <legend>新邮件载荷内容（默认仅推送元数据，不含正文）</legend>
      <label class="confirm">
        <input v-model="includeSubject" type="checkbox" />携带邮件主题（<code>subject</code>）
      </label>
      <label class="confirm">
        <input v-model="includeText" type="checkbox" />携带纯文本正文（<code>text</code>，上限 8 KB，不写入本地投递日志）
      </label>
    </fieldset>

    <div class="actions">
      <button class="primary" type="submit" :disabled="saving || !selectedEvents.length">
        {{ saving ? "正在保存…" : editingId ? "保存修改" : "创建 Webhook" }}
      </button>
      <button v-if="editingId" class="secondary" type="button" @click="resetForm">取消编辑</button>
    </div>
  </form>

  <section class="policy-block">
    <h2>已配置 Webhook</h2>
    <div class="data-table-wrap">
      <table class="data-table webhook-table">
        <thead>
          <tr>
            <th>名称与地址</th>
            <th>状态</th>
            <th>订阅事件</th>
            <th>载荷</th>
            <th>邮箱范围</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="hook in webhooks" :key="hook.id">
            <td>
              <b>{{ hook.name }}</b>
              <div class="webhook-url-cell">{{ hook.url }}</div>
            </td>
            <td class="nowrap">
              <span :class="hook.enabled ? 'status-ok' : 'status-warn'">
                <i class="health-dot" :class="{ off: !hook.enabled }"></i>{{ hook.enabled ? "已启用" : "已停用" }}
              </span>
            </td>
            <td>{{ hook.events.map((e) => EVENT_LABELS[e] ?? e).join("、") }}</td>
            <td class="nowrap">{{ payloadLabel(hook) }}</td>
            <td>{{ hook.mailboxIds.length ? hook.mailboxIds.map(mailboxLabel).join("、") : "全部邮箱" }}</td>
            <td class="nowrap">
              <div class="webhook-row-actions">
                <button class="secondary" type="button" :disabled="testingId === hook.id" @click="sendTest(hook)">
                  {{ testingId === hook.id ? "测试中…" : "发送测试" }}
                </button>
                <button class="secondary" type="button" @click="toggleEnabled(hook)">
                  {{ hook.enabled ? "停用" : "启用" }}
                </button>
                <button class="secondary" type="button" @click="startEdit(hook)">编辑</button>
                <button class="secondary" type="button" @click="rotateSecret(hook)">重置密钥</button>
                <button class="danger" type="button" @click="removeWebhook(hook)">删除</button>
              </div>
            </td>
          </tr>
          <tr v-if="!webhooks.length">
            <td colspan="6">还没有配置 Webhook。新建后有新邮件到达就会主动推送。</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>

  <section class="policy-block">
    <h2>最近投递记录（仅元数据，不含邮件内容）</h2>
    <div class="data-table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>时间</th>
            <th>Webhook</th>
            <th>事件</th>
            <th>结果</th>
            <th>状态码</th>
            <th>重试</th>
            <th>耗时</th>
            <th>原因码</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in deliveries" :key="item.id">
            <td class="nowrap">{{ formatTime(item.createdAt) }}</td>
            <td>{{ item.webhookName }}</td>
            <td class="nowrap">{{ EVENT_LABELS[item.event] ?? item.event }}</td>
            <td class="nowrap">
              <span :class="item.status === 'ok' ? 'status-ok' : 'status-warn'">
                {{ item.status === "ok" ? "成功" : "失败" }}
              </span>
            </td>
            <td class="nowrap">{{ item.httpStatus ?? "—" }}</td>
            <td class="nowrap">{{ item.attempts }} 次</td>
            <td class="nowrap">{{ item.durationMs }} ms</td>
            <td class="nowrap"><code>{{ item.errorCode ?? "—" }}</code></td>
          </tr>
          <tr v-if="!deliveries.length">
            <td colspan="8">暂无投递记录。可以点击「发送测试」验证连通性。</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>

  <section class="policy-block">
    <h2>接收端签名校验</h2>
    <p class="page-note">每次推送都会附带 <code>X-Nx-Inbox-Event</code>、<code>X-Nx-Inbox-Delivery</code>、<code>X-Nx-Inbox-Timestamp</code> 与 <code>X-Nx-Inbox-Signature</code> 请求头。校验方式：</p>
    <pre class="mcp-code">expected = "v1=" + HMAC_SHA256(secret, timestamp + "." + rawRequestBody)
timingSafeEqual(header["x-nx-inbox-signature"], expected)</pre>
  </section>
</template>
