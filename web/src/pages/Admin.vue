<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, type AuditRecord } from "../api";

const ACTION_OPTIONS = [
  { value: "", label: "全部动作" },
  { value: "message_read", label: "读信" },
  { value: "draft_prepared", label: "写草稿" },
  { value: "draft_rejected", label: "拒绝" },
  { value: "send_dry_run", label: "干跑" },
  { value: "send_submitted", label: "提交" },
  { value: "send_rejected", label: "发送拒绝" },
  { value: "organize", label: "整理" },
];

const records = ref<AuditRecord[]>([]);
const since = ref("");
const before = ref("");
const action = ref("");
const operator = ref("");
const loading = ref(true);
const error = ref("");

function formatTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { hour12: false });
}
function actionLabel(value: string) {
  return ACTION_OPTIONS.find((item) => item.value === value)?.label ?? value;
}
function cell(value: string | null) {
  return value || "—";
}
function toIso(value: string) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}
async function load() {
  loading.value = true;
  error.value = "";
  try {
    const params = new URLSearchParams();
    const sinceIso = toIso(since.value);
    const beforeIso = toIso(before.value);
    if (sinceIso) params.set("since", sinceIso);
    if (beforeIso) params.set("before", beforeIso);
    if (action.value) params.set("action", action.value);
    if (operator.value.trim()) params.set("operator", operator.value.trim());
    const query = params.toString();
    records.value = (
      await api<{ records: AuditRecord[] }>(`/api/audit${query ? `?${query}` : ""}`)
    ).records;
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    loading.value = false;
  }
}
onMounted(load);
</script>
<template>
  <div class="page-head">
    <div>
      <h1>审计</h1>
      <p>本页不做用户管理</p>
    </div>
  </div>
  <p class="page-note">只读查询（仅管理员可见）。不展示正文、主题、令牌、密码。留空操作者可查看全部成员记录，最多显示最近 100 条。</p>
  <form class="filter-bar" @submit.prevent="load">
    <label>开始时间
      <input v-model="since" type="datetime-local" />
    </label>
    <label>结束时间
      <input v-model="before" type="datetime-local" />
    </label>
    <label>动作
      <select v-model="action">
        <option v-for="item in ACTION_OPTIONS" :key="item.label" :value="item.value">
          {{ item.label }}
        </option>
      </select>
    </label>
    <label>操作者
      <input v-model="operator" placeholder="成员邮箱或操作者 ID（留空看全部）" />
    </label>
    <button class="secondary" type="submit">查询</button>
  </form>
  <p v-if="error" class="error">{{ error }} <button class="link-button" @click="load">重试</button></p>
  <div v-if="loading" class="table-skeleton" aria-label="正在读取审计">
    <div v-for="n in 4" :key="n" class="table-skel-row"><span></span><span></span><span></span><span></span></div>
  </div>
  <div v-else-if="!records.length" class="empty">
    <h2>没有符合条件的记录</h2>
    <p>没有匹配当前筛选条件的审计记录。换一个时间、动作或操作者再查一次。</p>
  </div>
  <div v-else class="data-table-wrap">
    <table class="data-table">
      <thead>
        <tr>
          <th>时间</th>
          <th>动作</th>
          <th>工具</th>
          <th>操作者</th>
          <th>邮箱 id</th>
          <th>草稿 id</th>
          <th>原因码</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(record, index) in records" :key="`${record.at}-${record.action}-${index}`">
          <td class="nowrap tabular">{{ formatTime(record.at) }}</td>
          <td class="nowrap">{{ actionLabel(record.action) }}</td>
          <td class="nowrap">{{ record.tool }}</td>
          <td>{{ record.actor }}</td>
          <td>{{ cell(record.mailboxId) }}</td>
          <td>{{ cell(record.draftId) }}</td>
          <td>{{ cell(record.reason) }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
