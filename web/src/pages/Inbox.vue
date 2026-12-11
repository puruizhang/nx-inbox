<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { api, type Mailbox, type Message, type SyncStatus } from "../api";
import MessageTable from "../components/MessageTable.vue";
import AppIcon from "../components/AppIcon.vue";

const route = useRoute();
const mailboxes = ref<Mailbox[]>([]);
const mailbox = ref("");
const folderLabel = ref(localStorage.getItem("nx-inbox-folder-label") || "收件箱");
const messages = ref<Message[]>([]);
const loading = ref(false);
const error = ref("");
const range = ref("7");
const unreadOnly = ref(false);
const guideHint = ref(localStorage.getItem("nx-inbox-ai-guide-hint-dismissed") !== "1");
const nextCursor = ref<string | null>(null);
const syncStatus = ref<SyncStatus | null>(null);
let syncPollTimer: number | undefined;
const visibleMessages = computed(() => unreadOnly.value ? messages.value.filter((message) => message.unread) : messages.value);
const unreadCount = computed(() => messages.value.filter((message) => message.unread).length);
const attachmentCount = computed(() => messages.value.filter((message) => message.attachments?.length).length);
const currentMailboxInfo = computed(() => mailboxes.value.find((box) => box.id === mailbox.value) ?? mailboxes.value[0]);
function dismissGuideHint() { localStorage.setItem("nx-inbox-ai-guide-hint-dismissed", "1"); guideHint.value = false; }

function resolveFolderName(box: Mailbox | undefined): string {
  if (!box) return localStorage.getItem("nx-inbox-folder-label") || "收件箱";
  const names: Record<string, string> = {
    inbox: "收件箱",
    sent: "已发送",
    archive: "归档",
    junk: "垃圾箱",
    drafts: "草稿",
    other: box.displayName,
  };
  return names[box.folderRole ?? "other"] ?? box.displayName;
}

async function load(append = false, refresh = false, silent = false) {
  window.clearTimeout(syncPollTimer);
  if (!silent) loading.value = true;
  error.value = "";
  try {
    if (!mailboxes.value.length) {
      mailboxes.value = (
        await api<{ mailboxes: Mailbox[] }>("/api/mail/mailboxes")
      ).mailboxes;
    }
    if (!mailboxes.value.length) {
      mailbox.value = "";
      messages.value = [];
      nextCursor.value = null;
      syncStatus.value = null;
      folderLabel.value = "收件箱";
      localStorage.removeItem("nx-inbox-mailbox");
      localStorage.removeItem("nx-inbox-connection");
      localStorage.removeItem("nx-inbox-folder-label");
      return;
    }
    const validIds = new Set(mailboxes.value.map((box) => box.id));
    const queryMailbox = typeof route.query.mailboxId === "string" ? route.query.mailboxId : "";
    const storedMailbox = localStorage.getItem("nx-inbox-mailbox") ?? "";
    const fallbackMailbox =
      mailboxes.value.find((box) => box.folderRole === "inbox")?.id ||
      mailboxes.value[0]?.id ||
      "";
    const resolvedMailbox =
      [mailbox.value, queryMailbox, storedMailbox].find((id) => id && validIds.has(id)) ||
      fallbackMailbox;
    mailbox.value = resolvedMailbox;
    const activeBox = mailboxes.value.find((box) => box.id === mailbox.value);
    folderLabel.value = resolveFolderName(activeBox);
    if (activeBox) {
      localStorage.setItem("nx-inbox-mailbox", activeBox.id);
      localStorage.setItem("nx-inbox-connection", activeBox.connectionId || activeBox.id);
      localStorage.setItem("nx-inbox-folder-label", folderLabel.value);
    }
    const params = new URLSearchParams({
      query: "",
      mailboxId: mailbox.value,
      limit: "25",
    });
    if (range.value !== "all") { const start = new Date(); start.setDate(start.getDate() - Number(range.value)); params.set("since", start.toISOString()); }
    if (append && nextCursor.value) params.set("cursor", nextCursor.value);
    if (refresh) params.set("refresh", "1");
    const result = await api<{
      messages: Message[];
      nextCursor: string | null;
      syncStatus?: SyncStatus;
    }>(`/api/mail/search?${params}`);
    messages.value = append
      ? [...messages.value, ...result.messages]
      : result.messages;
    nextCursor.value = result.nextCursor;
    syncStatus.value = result.syncStatus ?? null;
    if (!append && result.syncStatus?.state === "syncing") {
      syncPollTimer = window.setTimeout(() => {
        void load(false, false, true);
      }, 3000);
    }
  } catch (exception) {
    if (!silent) error.value = (exception as Error).message;
  } finally {
    if (!silent) loading.value = false;
  }
}
function useSelectedMailbox(event: Event) {
  const nextId = (event as CustomEvent<string>).detail;
  if (!nextId) return;
  mailbox.value = nextId;
  const activeBox = mailboxes.value.find((box) => box.id === nextId);
  folderLabel.value = resolveFolderName(activeBox);
  load();
}
watch(
  () => route.query.mailboxId,
  (next) => {
    if (typeof next === "string" && next && next !== mailbox.value) {
      mailbox.value = next;
      const activeBox = mailboxes.value.find((box) => box.id === next);
      folderLabel.value = resolveFolderName(activeBox);
      load();
    }
  },
);
onMounted(() => {
  load();
  window.addEventListener("nx-inbox-mailbox-change", useSelectedMailbox);
});
onUnmounted(() => {
  window.clearTimeout(syncPollTimer);
  window.removeEventListener("nx-inbox-mailbox-change", useSelectedMailbox);
});
</script>

<template>
  <div v-if="guideHint && mailboxes.length" class="ai-tip">
    <i class="tip-icon tone-violet"><AppIcon name="sparkles" :size="18" /></i>
    <span><b>也可以接到 AI 里用</b>列信、搜索、读信、写草稿都能交给它；发出还是你自己确认一次。</span>
    <div class="tip-actions">
      <router-link class="primary button-link" to="/help/ai">查看引导</router-link>
      <button class="ghost-btn" @click="dismissGuideHint">知道了</button>
    </div>
  </div>
  <section v-if="mailboxes.length" class="kpi-strip" aria-label="当前文件夹概览">
    <button type="button" class="kpi-card tone-teal" :class="{ active: unreadOnly }" @click="unreadOnly = !unreadOnly">
      <span class="kpi-icon tone-teal"><AppIcon name="mail" :size="18" /></span>
      <span class="kpi-meta">
        <small>未读邮件</small>
        <strong class="tabular">{{ unreadCount }}</strong>
      </span>
      <span class="kpi-pill">{{ unreadOnly ? "仅看未读" : "点击筛选" }}</span>
    </button>
    <div class="kpi-card tone-indigo">
      <span class="kpi-icon tone-indigo"><AppIcon name="inbox" :size="18" /></span>
      <span class="kpi-meta">
        <small>已加载</small>
        <strong class="tabular">{{ messages.length }}</strong>
      </span>
      <span class="kpi-pill">{{ range === "all" ? "全部时间" : `近 ${range} 天` }}</span>
    </div>
    <div class="kpi-card tone-amber">
      <span class="kpi-icon tone-amber"><AppIcon name="paperclip" :size="18" /></span>
      <span class="kpi-meta">
        <small>含附件</small>
        <strong class="tabular">{{ attachmentCount }}</strong>
      </span>
      <span class="kpi-pill">{{ currentMailboxInfo?.address || "已连接" }}</span>
    </div>
  </section>
  <div class="page-head">
    <div>
      <h1>
        {{ folderLabel }}
        <span v-if="unreadCount" class="title-count tabular">{{ unreadCount }} 未读</span>
        <span v-if="syncStatus?.state === 'syncing'" class="sync-pill"><i class="sync-dot"></i>后台同步近 {{ syncStatus.windowDays }} 天…</span>
      </h1>
      <p>按时间查看当前文件夹，点击邮件可展开正文与会话脉络</p>
    </div>
    <div class="actions">
      <router-link class="primary button-link" to="/mail/compose"><AppIcon name="plus" :size="16" />新建草稿</router-link>
      <select v-model="range" aria-label="时间范围" @change="load()">
        <option value="7">近 7 天</option>
        <option value="30">近 30 天</option>
        <option value="all">全部</option>
      </select>
      <button class="filter-button" :class="{ active: unreadOnly }" type="button" @click="unreadOnly=!unreadOnly"><AppIcon name="mail" :size="14" />未读</button>
      <button class="secondary" type="button" :disabled="loading" @click="load(false, true)"><AppIcon name="refresh" :size="16" :class="{ 'icon-spin': loading }" />刷新</button>
    </div>
  </div>
  <p v-if="error" class="error">
    {{ error }} <button class="text-button" @click="load()">重试</button>
  </p>
  <section v-if="!loading && !mailboxes.length" class="empty-connect"><span class="empty-icon"><AppIcon name="inbox" :size="28" /></span><h2>还没有邮件进来</h2><p>连上邮箱，收件会出现在这里。</p><div class="empty-actions"><router-link class="primary button-link" to="/onboarding/connect">连接邮箱</router-link><router-link class="secondary button-link" to="/help/ai"><AppIcon name="sparkles" :size="16" />先看看怎么接到 AI</router-link></div></section>
  <MessageTable
    v-else
    :messages="visibleMessages"
    :loading="loading"
    empty-text="本箱近窗无邮件"
  /><button
    v-if="nextCursor && !loading"
    class="more-button"
    @click="load(true)"
  >
    加载更多
  </button>
</template>
