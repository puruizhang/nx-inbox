<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, type DraftSummary, type Mailbox } from "../api";

const STATUS_OPTIONS = [
  { value: "prepared", label: "待确认" },
  { value: "sending", label: "提交中" },
  { value: "send_unknown", label: "结果未知" },
  { value: "sent", label: "已发送" },
  { value: "rejected", label: "已拒绝" },
  { value: "expired", label: "已过期" },
  { value: "", label: "全部状态" },
];

const mailboxes = ref<Mailbox[]>([]);
const drafts = ref<DraftSummary[]>([]);
const status = ref("prepared");
const mailboxId = ref("");
const loading = ref(true);
const error = ref("");
const discarding = ref("");
let requestSeq = 0;

function formatTime(value: string) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { hour12: false });
}
function statusLabel(value: string) {
  return STATUS_OPTIONS.find((item) => item.value === value)?.label ?? value;
}
function statusClass(value: string) {
  return `is-${["prepared", "sending", "send_unknown", "sent", "rejected", "expired"].includes(value) ? value : "expired"}`;
}
function sourceLabel(value: string) {
  if (value === "web") return "本页撰写";
  if (value === "mcp") return "MCP";
  return "未知";
}
function recipients(draft: DraftSummary) {
  const to = draft.to.join("、") || "无";
  const extra = draft.cc.length + draft.bcc.length;
  return extra ? `${to}（另有 ${extra} 人抄送/密送）` : to;
}
async function load() {
  const seq = ++requestSeq;
  loading.value = true;
  error.value = "";
  try {
    const params = new URLSearchParams();
    if (status.value) params.set("status", status.value);
    if (mailboxId.value) params.set("mailboxId", mailboxId.value);
    const query = params.toString();
    const draftsPromise = api<{ drafts: DraftSummary[] }>(
      `/api/mail/drafts${query ? `?${query}` : ""}`,
    );
    const mailboxesPromise = mailboxes.value.length
      ? Promise.resolve<{ mailboxes: Mailbox[] } | null>(null)
      : api<{ mailboxes: Mailbox[] }>("/api/mail/mailboxes").catch(() => null);
    const [draftsResult, mailboxesResult] = await Promise.all([draftsPromise, mailboxesPromise]);
    if (seq !== requestSeq) return;
    if (mailboxesResult) mailboxes.value = mailboxesResult.mailboxes;
    drafts.value = draftsResult.drafts;
  } catch (exception) {
    if (seq !== requestSeq) return;
    error.value = (exception as Error).message;
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}
async function discard(draft: DraftSummary) {
  if (draft.status !== "prepared" || discarding.value) return;
  discarding.value = draft.id;
  error.value = "";
  try {
    await api(`/api/mail/drafts/${encodeURIComponent(draft.id)}/reject`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    await load();
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    discarding.value = "";
  }
}
onMounted(load);
</script>
<template>
  <div class="page-head">
    <div>
      <h1>待确认<span v-if="!loading && drafts.length" class="title-count tabular">{{ drafts.length }} 条</span></h1>
      <p>Agent 写好的草稿会出现在这里，确认仍走原来的确认页</p>
    </div>
    <div class="actions">
      <router-link class="primary button-link" to="/mail/compose">去写新草稿</router-link>
    </div>
  </div>
  <form class="filter-bar" @submit.prevent="load">
    <label>状态
      <select v-model="status" @change="load">
        <option v-for="item in STATUS_OPTIONS" :key="item.label" :value="item.value">
          {{ item.label }}
        </option>
      </select>
    </label>
    <label>发件连接
      <select v-model="mailboxId" @change="load">
        <option value="">全部</option>
        <option v-for="box in mailboxes" :key="box.id" :value="box.id">
          {{ box.displayName }} · {{ box.address }}
        </option>
      </select>
    </label>
  </form>
  <p v-if="error" class="error">{{ error }} <button class="link-button" @click="load">重试</button></p>
  <div v-if="loading" class="table-skeleton" aria-label="正在读取草稿队列">
    <div v-for="n in 4" :key="n" class="table-skel-row"><span></span><span></span><span></span><span></span></div>
  </div>
  <div v-else-if="!drafts.length" class="empty">
    <div class="empty-icon">稿</div>
    <h2>{{ status === "prepared" && !mailboxId ? "还没有待确认草稿" : "没有符合筛选的草稿" }}</h2>
    <p>Agent 写好的草稿会出现在这里。你在草稿闸门里生成的草稿也会进入这个队列。</p>
  </div>
  <div v-else class="data-table-wrap">
    <table class="data-table responsive-cards">
      <thead>
        <tr>
          <th>主题</th>
          <th>收件人</th>
          <th>发件身份</th>
          <th>创建时间</th>
          <th>过期时间</th>
          <th>来源</th>
          <th>状态</th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="draft in drafts" :key="draft.id">
          <td class="col-subject cell-primary" data-label="主题">{{ draft.subject || "（无主题）" }}</td>
          <td class="col-recipients" data-label="收件人">{{ recipients(draft) }}</td>
          <td class="nowrap" data-label="发件身份">{{ draft.from || draft.mailboxId }}</td>
          <td class="nowrap tabular" data-label="创建时间">{{ formatTime(draft.createdAt) }}</td>
          <td class="nowrap tabular" data-label="过期时间">{{ formatTime(draft.expiresAt) }}</td>
          <td class="nowrap" data-label="来源">{{ sourceLabel(draft.source) }}</td>
          <td class="cell-status" data-label="状态"><span class="status-badge" :class="statusClass(draft.status)">{{ statusLabel(draft.status) }}</span></td>
          <td class="row-actions cell-actions" data-label="操作">
            <router-link :to="`/mail/drafts/${encodeURIComponent(draft.id)}`">打开</router-link>
            <button
              v-if="draft.status === 'prepared'"
              class="link-button"
              :disabled="discarding === draft.id"
              @click="discard(draft)"
            >
              {{ discarding === draft.id ? "正在废弃…" : "废弃" }}
            </button>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
