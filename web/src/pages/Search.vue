<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { api, type Mailbox, type Message } from "../api";
import MessageTable from "../components/MessageTable.vue";
const query = ref("");
const chips = ref<string[]>([]);
const sender = ref("");
const since = ref("");
const until = ref("");
const mailbox = ref("");
const includeBody = ref(false);
const mailboxes = ref<Mailbox[]>([]);
const messages = ref<Message[]>([]);
const scope = ref("");
const nextCursor = ref<string | null>(null);
const lastParams = ref<URLSearchParams | null>(null);
const error = ref("");
const loading = ref(false);
const loadingMore = ref(false);
const mailboxErrors = ref<Array<{ mailboxId: string; message: string }>>([]);
const groups = computed(() => {
  const map = new Map<string, Mailbox[]>();
  for (const box of mailboxes.value) {
    const key = box.address || box.connectionId || "邮箱";
    map.set(key, [...(map.get(key) ?? []), box]);
  }
  return [...map.entries()].map(([address, boxes]) => ({ address, boxes }));
});
const scopeHint = computed(() =>
  includeBody.value
    ? "当前匹配主题、发件人和正文。正文是逐封文本匹配，不是语义检索。"
    : "当前只匹配主题和发件人。勾选「含正文」后才会逐封匹配正文。",
);
function syncChips() {
  chips.value = query.value
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}
function removeChip(chip: string) {
  chips.value = chips.value.filter((item) => item !== chip);
  query.value = chips.value.join(" ");
}
async function search(append = false) {
  if (append) {
    if (!nextCursor.value || loading.value || loadingMore.value) return;
    loadingMore.value = true;
  } else {
    syncChips();
    loading.value = true;
    nextCursor.value = null;
  }
  error.value = "";
  try {
    let params: URLSearchParams;
    if (append && lastParams.value) {
      params = new URLSearchParams(lastParams.value);
      params.set("cursor", nextCursor.value!);
    } else {
      params = new URLSearchParams({ query: chips.value.join(" ") });
      if (includeBody.value) params.set("includeBody", "1");
      if (sender.value) params.set("sender", sender.value);
      if (mailbox.value) params.set("mailboxId", mailbox.value);
      if (since.value) params.set("since", since.value);
      if (until.value) {
        const end = new Date(until.value);
        end.setDate(end.getDate() + 1);
        params.set("before", end.toISOString());
      }
      lastParams.value = new URLSearchParams(params);
    }
    const result = await api<{
      messages: Message[];
      nextCursor?: string | null;
      matchScope?: string;
      mailboxErrors?: Array<{ mailboxId: string; message: string }>;
    }>(`/api/mail/search?${params}`);
    messages.value = append ? [...messages.value, ...result.messages] : result.messages;
    nextCursor.value = result.nextCursor ?? null;
    scope.value = result.matchScope ?? "";
    mailboxErrors.value = result.mailboxErrors ?? [];
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    loading.value = false;
    loadingMore.value = false;
  }
}
onMounted(async () => {
  try {
    mailboxes.value = (
      await api<{ mailboxes: Mailbox[] }>("/api/mail/mailboxes")
    ).mailboxes;
  } catch (exception) {
    error.value = (exception as Error).message;
  }
});
</script>
<template>
  <div class="page-head">
    <div>
      <h1>搜索</h1>
      <p>按关键词、发件人和日期筛选</p>
    </div>
  </div>
  <form class="search-form" @submit.prevent="search()">
    <label
      >关键词<input
        v-model="query"
        :placeholder="includeBody ? '主题、发件人或正文' : '主题或发件人'"
        @blur="syncChips"
      /><span v-if="chips.length" class="chips"
        ><button
          v-for="chip in chips"
          :key="chip"
          type="button"
          @click="removeChip(chip)"
        >
          {{ chip }} ×
        </button></span
      ></label
    ><label
      >发件人<input v-model="sender" placeholder="name@example.com" /></label
    ><label
      >邮箱<select v-model="mailbox">
        <option value="">全部邮箱</option>
        <optgroup v-for="group in groups" :key="group.address" :label="group.address">
          <option v-for="box in group.boxes" :key="box.id" :value="box.id">
            {{ box.displayName }}
          </option>
        </optgroup>
      </select></label
    ><label>开始日期<input v-model="since" type="date" /></label
    ><label>结束日期<input v-model="until" type="date" /></label
    ><label class="check include-body"><input v-model="includeBody" type="checkbox" />含正文</label
    ><button class="primary">搜索</button>
  </form>
  <p class="hint">{{ scopeHint }}</p>
  <p v-if="scope" class="hint">本次匹配范围：{{ scope }}</p>
  <p v-if="error" class="error">
    {{ error }} <button class="text-button" @click="search()">重试</button>
  </p>
  <p v-for="failure in mailboxErrors" :key="failure.mailboxId" class="error">
    {{ failure.mailboxId }}：{{ failure.message }}
  </p>
  <MessageTable
    :messages="messages"
    :loading="loading"
    :match-scope="scope"
  />
  <button
    v-if="nextCursor && !loading"
    type="button"
    class="more-button"
    :disabled="loadingMore"
    @click="search(true)"
  >
    {{ loadingMore ? "正在加载…" : "加载更多" }}
  </button>
</template>
