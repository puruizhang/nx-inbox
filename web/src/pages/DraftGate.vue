<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { api, formatBytes, type Draft, type Quota, type RuleWarning } from "../api";
import AppIcon from "../components/AppIcon.vue";
const route = useRoute();
const router = useRouter();
const approval = computed(() => route.path.startsWith("/mail/approvals"));
const draft = ref<Draft | null>(null);
const quota = ref<Quota | null>(null);
const warnings = ref<RuleWarning[]>([]);
const confirmed = ref(false);
const onceDryRun = ref(false);
const reason = ref("wrong_content");
const loading = ref(true);
const sending = ref(false);
const error = ref("");
const toast = ref("");
const lastDryRun = ref(false);
const sentMailboxId = ref("");
const missingSend = ref(false);
const canConfirm = ref(true);
const STATUS_LABELS: Record<string, string> = {
  prepared: "待确认",
  sending: "提交中",
  send_unknown: "结果未知",
  sent: "已发送",
  rejected: "已废弃",
  expired: "已过期",
};
const isPrepared = computed(() => draft.value?.status === "prepared");
const isSent = computed(() => draft.value?.status === "sent");
const isSending = computed(() => draft.value?.status === "sending");
const isSendUnknown = computed(() => draft.value?.status === "send_unknown");
const statusLabel = computed(() =>
  draft.value ? STATUS_LABELS[draft.value.status] ?? draft.value.status : "",
);
const statusTone = computed(() => {
  switch (draft.value?.status) {
    case "sent":
      return "tone-emerald";
    case "sending":
      return "tone-sky";
    case "send_unknown":
      return "tone-rose";
    case "rejected":
      return "tone-rose";
    case "expired":
      return "tone-slate";
    default:
      return "tone-amber";
  }
});
const FAILURES: Record<string, string> = {
  quota_exceeded: "本小时发送配额已用尽",
  from_mismatch: "发件人与该连接已授权的地址不一致",
  smtp_not_configured: "该连接未配置 SMTP，无法发送",
  stub_mailbox: "示例邮箱不能发送",
  empty_body: "正文为空，未提交",
  leftover_placeholder: "仍有未替换的占位符，未提交",
  duplicate: "与短时间内已发送的邮件完全相同，未提交",
  claimed_attachment: "正文写了附件但没有附件，未提交",
  mailbox_forbidden: "你没有确认这只邮箱的权限",
  session_required: "发送需要使用你的网页登录会话，请重新登录后再试",
  draft_not_sendable: "草稿当前状态不可发送，已同步最新状态",
  send_in_progress: "这封邮件正在提交发送中，请稍后刷新，不要重复提交",
  recipient_not_allowlisted: "收件人不在管理员允许的发送名单内，未提交",
  llm_off_topic: "内容安全复核未通过（疑偏离预期主题），未提交",
  llm_review_unavailable: "内容安全复核服务暂不可用，请稍后重试",
  infected_attachment: "检测到恶意软件附件，已拦截发送",
  send_outcome_unknown: "上游投递结果未知，已锁定防重发，请先到已发送文件夹核对后再决定是否重新起草",
};
function failureText(exception: Error & { payload?: { error?: string; message?: string } }): string {
  const code = exception.payload?.error ?? "";
  if (code && FAILURES[code]) return FAILURES[code];
  const message = exception.message;
  if (!message || message === code) return "发送没有成功，请稍后重试";
  return message;
}
const REASONS = [
  { value: "wrong_recipient", label: "收件人有误" },
  { value: "wrong_content", label: "内容有误" },
  { value: "not_needed", label: "不再需要发送" },
  { value: "policy", label: "不符合发送策略" },
  { value: "other", label: "其他" },
];
async function load() {
  loading.value = true;
  error.value = "";
  missingSend.value = false;
  try {
    const result = await api<{
      draft: Draft;
      quota?: Quota;
      ruleWarnings?: RuleWarning[];
      canConfirm?: boolean;
    }>(`/api/mail/drafts/${encodeURIComponent(String(route.params.draftId))}`);
    draft.value = result.draft;
    quota.value = result.quota ?? null;
    warnings.value = result.ruleWarnings ?? [];
    canConfirm.value = result.canConfirm !== false;
  } catch (exception) {
    const ex = exception as Error & { status?: number; payload?: { error?: string } };
    missingSend.value = ex.status === 401;
    error.value = failureText(ex);
  } finally {
    loading.value = false;
  }
}
async function send() {
  if (!confirmed.value || !draft.value || sending.value || !canConfirm.value) return;
  error.value = "";
  toast.value = "";
  lastDryRun.value = false;
  sending.value = true;
  try {
    const result = await api<{ dryRun: boolean; sent: boolean; sentMailboxId?: string }>(
      `/api/mail/drafts/${encodeURIComponent(String(route.params.draftId))}/send`,
      { method: "POST", body: sendPayload() },
    );
    lastDryRun.value = result.dryRun;
    toast.value = result.dryRun ? "dry-run 已模拟" : "已提交发送";
    sentMailboxId.value = result.sentMailboxId ?? "";
    if (!result.dryRun) confirmed.value = false;
    await load();
  } catch (exception) {
    const ex = exception as Error & { status?: number; payload?: { error?: string } };
    const code = ex.payload?.error ?? "";
    missingSend.value = ex.status === 401;
    const failureMessage =
      ex.status === 401
        ? "发送使用你的登录会话，请先登录本人账号再回到确认页。"
        : failureText(ex);
    if (ex.status === 409 || code === "draft_not_sendable") {
      confirmed.value = false;
      await load();
    }
    error.value = failureMessage;
  } finally {
    sending.value = false;
  }
}
function sendPayload() {
  if (onceDryRun.value) return JSON.stringify({ confirmed: true, dryRun: true });
  return JSON.stringify({ confirmed: true });
}
async function rejectHeld() {
  if (!draft.value || sending.value) return;
  sending.value = true;
  error.value = "";
  try {
    await api(`/api/mail/drafts/${encodeURIComponent(draft.value.id)}/reject`, {
      method: "POST",
      body: JSON.stringify({ reason: reason.value }),
    });
    await router.push("/mail/approvals");
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    sending.value = false;
  }
}
async function discard() {
  if (sending.value) return;
  error.value = "";
  if (draft.value && draft.value.status === "prepared") {
    sending.value = true;
    try {
      await api(
        `/api/mail/drafts/${encodeURIComponent(draft.value.id)}/reject`,
        { method: "POST", body: JSON.stringify({}) },
      );
    } catch (exception) {
      error.value = (exception as Error).message || "废弃失败，请稍后重试";
      return;
    } finally {
      sending.value = false;
    }
  }
  await router.push(approval.value ? "/mail/approvals" : "/mail");
}
onMounted(load);
</script>
<template>
  <div class="page-head">
    <div>
      <h1>{{ approval ? "审批确认" : "发送确认" }}</h1>
      <p>只发送此服务端快照，不支持在确认页修改，也不能增删附件</p>
    </div>
  </div>
  <div v-if="isSent" class="banner-success" role="status">
    <AppIcon name="check" />
    <span><b>这封邮件已提交发送</b>服务端已按隐私策略清除正文与附件快照，可前往已发送文件夹查看。</span>
  </div>
  <div v-else-if="isSending" class="banner-info" role="status">
    <AppIcon name="clock" />
    <span><b>这封邮件正在提交发送</b>系统正在投递中，请稍后刷新状态，不要重复提交。</span>
  </div>
  <div v-else-if="isSendUnknown" class="banner-danger" role="status">
    <AppIcon name="warning" />
    <span><b>上游投递结果未知，已锁定防重发</b>请先前往已发送文件夹核对是否已送达，再决定是否重新起草。</span>
  </div>
  <div v-else-if="!draft || isPrepared" class="banner-danger">
    <AppIcon name="warning" />
    <span><b>发出前请再看一眼收件人和正文</b>没勾选确认前不能发送，也不会自动发出。</span>
  </div>
  <div v-if="loading" class="snapshot-loading" aria-label="正在读取草稿快照">
    <span class="skel-line w-40"></span>
    <span class="skel-line w-85"></span>
    <span class="skel-line w-60"></span>
    <span class="skel-line w-90"></span>
  </div>
  <section v-else-if="draft" class="snapshot">
    <div class="snapshot-title">
      草稿快照
      <span class="badge" :class="statusTone">{{ statusLabel }}</span>
      <span class="badge">{{
        draft.dryRun ? "DRY-RUN 开" : "DRY-RUN 关"
      }}</span>
    </div>
    <p v-if="quota && isPrepared" class="hint">本小时剩余配额：{{ quota.remaining }} / {{ quota.limit }}</p>
    <ul v-if="warnings.length && isPrepared" class="rule-warnings">
      <li v-for="warning in warnings" :key="warning.code">{{ warning.message }}</li>
    </ul>
    <dl>
      <dt>draft_id</dt>
      <dd>{{ draft.id }}</dd>
      <dt>过期时间</dt>
      <dd class="tabular">{{ new Date(draft.expiresAt).toLocaleString("zh-CN") }}</dd>
      <dt>发件箱</dt>
      <dd>{{ draft.mailboxId }}</dd>
      <dt>From</dt>
      <dd>{{ draft.from }}</dd>
      <template v-if="draft.ownerEmail">
        <dt>起草人</dt>
        <dd>{{ draft.ownerEmail }}</dd>
      </template>
      <template v-if="draft.rejectReason">
        <dt>拒绝原因码</dt>
        <dd>{{ draft.rejectReason }}</dd>
      </template>
      <dt>To</dt>
      <dd>{{ draft.to.join(", ") }}</dd>
      <dt>Cc</dt>
      <dd>{{ draft.cc.join(", ") || "无" }}</dd>
      <dt>Bcc</dt>
      <dd>{{ draft.bcc.join(", ") || "无" }}</dd>
      <dt>主题</dt>
      <dd>
        <template v-if="draft.subject">{{ draft.subject }}</template>
        <span v-else-if="isSent" class="muted">已发送并按隐私策略清除</span>
        <template v-else>无</template>
      </dd>
      <dt>附件</dt>
      <dd>
        <template v-if="draft.attachments?.length">
          <span v-for="file in draft.attachments" :key="file.name" class="attachment-name">
            {{ file.name }} <span class="muted">{{ formatBytes(file.size) }}</span>
          </span>
        </template>
        <span v-else-if="isSent" class="muted">已发送并按隐私策略清除</span>
        <template v-else>无</template>
      </dd>
      <dt>正文</dt>
      <dd>
        <pre v-if="draft.text" class="snapshot-body">{{ draft.text }}</pre>
        <span v-else-if="isSent" class="muted">已发送并按隐私策略清除</span>
        <span v-else class="muted">空</span>
      </dd>
    </dl>
    <p v-if="draft.status === 'rejected'" class="error">
      此草稿已拒绝或废弃，不能发送。
    </p>
    <p v-else-if="draft.status === 'expired'" class="error">
      此草稿已过期，不能发送。
    </p>
  </section>
  <p v-if="error" class="error">
    {{ error }} <button class="text-button" @click="load">重试读取</button>
  </p>
  <div class="gate-confirm-dock" :class="{ 'is-prepared': draft && isPrepared }">
    <div v-if="draft && isPrepared && !canConfirm" class="banner-info" role="status">
      <AppIcon name="lock" />
      <span><b>无发信确认权限</b>你没有该邮箱的发信确认权限，请等待具备确认权限的审批人审核发送。</span>
    </div>
    <template v-if="canConfirm">
      <label v-if="draft && isPrepared" class="confirm"
        ><input v-model="confirmed" type="checkbox" />
        我已核对收件人与正文，确认发出</label
      >
      <label v-if="draft && isPrepared" class="confirm"
        ><input v-model="onceDryRun" type="checkbox" />
        本次只做 dry-run，不改变全局开关</label
      >
    </template>
    <label v-if="approval && draft && isPrepared && canConfirm" class="stack-field"
      >拒绝原因码
      <select v-model="reason">
        <option v-for="item in REASONS" :key="item.value" :value="item.value">{{ item.label }}</option>
      </select>
    </label>
    <p v-if="draft && isPrepared && canConfirm" class="send-hint">
      {{
        missingSend
          ? "请先用本人账号登录，再回到确认页发送。"
          : "发送使用你的登录会话，无需粘贴任何口令。确认页不能改附件。"
      }}
    </p>
    <p v-if="toast" class="toast success" role="status">{{ toast }}</p>
    <p v-if="lastDryRun" class="hint">本次仅执行了 dry-run 模拟，未真正发出，草稿仍保持待确认状态。</p>
    <div class="actions">
      <template v-if="draft && isSent">
        <router-link
          class="primary"
          :to="sentMailboxId ? { path: '/mail', query: { mailboxId: sentMailboxId } } : { path: '/mail' }"
        >
          打开已发送
        </router-link>
        <button class="secondary" @click="router.push(approval ? '/mail/approvals' : '/mail/drafts')">
          {{ approval ? "返回审批队列" : "返回草稿列表" }}
        </button>
      </template>
      <template v-else-if="draft && isPrepared">
        <button v-if="approval" class="secondary" @click="router.push('/mail/approvals')">返回</button>
        <button v-if="!approval" class="danger" :disabled="sending" @click="discard">废弃</button>
        <button
          v-if="approval && canConfirm"
          class="danger"
          :disabled="sending"
          @click="rejectHeld"
        >
          拒绝
        </button>
        <button
          v-if="canConfirm"
          class="primary"
          :disabled="!confirmed || sending"
          @click="send"
        >
          {{ sending ? "正在确认…" : approval ? "批准并提交" : "确认发送" }}
        </button>
      </template>
      <template v-else-if="draft">
        <button v-if="isSending" class="secondary" @click="load">刷新状态</button>
        <button class="secondary" @click="router.push(approval ? '/mail/approvals' : '/mail/drafts')">
          {{ approval ? "返回审批队列" : "返回草稿列表" }}
        </button>
      </template>
    </div>
  </div>
</template>
