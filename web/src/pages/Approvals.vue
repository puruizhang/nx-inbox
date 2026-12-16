<script setup lang="ts">
import { onMounted, ref } from "vue";

import { api } from "../api";

type ApprovalDraft = {
  id: string;
  subject: string;
  from: string;
  to: string[];
  createdAt: string;
  expiresAt: string;
  status: string;
  ownerEmail: string;
  rejectReason: string | null;
};

const BUCKETS = [
  { value: "pending", label: "待我审批" },
  { value: "mine", label: "我发起的" },
  { value: "rejected", label: "已拒绝" },
];
const REASONS: Record<string, string> = {
  wrong_recipient: "收件人有误",
  wrong_content: "内容有误",
  not_needed: "不再需要发送",
  policy: "不符合发送策略",
  other: "其他",
};

const bucket = ref("pending");
const drafts = ref<ApprovalDraft[]>([]);
const error = ref("");
const loading = ref(true);
let requestSeq = 0;

const STATUS_LABELS: Record<string, string> = {
  prepared: "待确认",
  sending: "提交中",
  send_unknown: "结果未知",
  sent: "已发送",
  rejected: "已拒绝",
  expired: "已过期",
};

function statusLabel(value: string) {
  return STATUS_LABELS[value] ?? value;
}

function statusClass(value: string) {
  return `is-${value in STATUS_LABELS ? value : "expired"}`;
}

function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

async function load() {
  const seq = ++requestSeq;
  loading.value = true;
  error.value = "";
  try {
    const result = await api<{ drafts: ApprovalDraft[] }>(`/api/mail/approvals?bucket=${bucket.value}`);
    if (seq !== requestSeq) return;
    drafts.value = result.drafts ?? [];
  } catch (exception) {
    if (seq !== requestSeq) return;
    error.value = (exception as Error).message;
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

function choose(value: string) {
  bucket.value = value;
  load();
}

onMounted(load);
</script>
<template>
  <div class="page-head">
    <div>
      <h1>待我审批<span v-if="!loading && drafts.length" class="title-count tabular">{{ drafts.length }} 条</span></h1>
      <p>起草人和审批人可以不是同一人。打开后核对快照，勾选后再批准或拒绝。拒绝要留下原因码。批准后只提交一次。</p>
    </div>
  </div>
  <div class="bucket-tabs" role="tablist">
    <button v-for="item in BUCKETS" :key="item.value" type="button" :aria-pressed="bucket === item.value" @click="choose(item.value)">{{ item.label }}</button>
  </div>
  <p v-if="error" class="error">{{ error }}</p>
  <div v-if="loading" class="table-skeleton" aria-label="正在读取审批列表">
    <div v-for="n in 4" :key="n" class="table-skel-row"><span></span><span></span><span></span><span></span></div>
  </div>
  <div v-else class="data-table-wrap">
    <table class="data-table responsive-cards">
      <thead>
        <tr><th>主题</th><th>收件人</th><th>发件身份</th><th>起草人</th><th>创建时间</th><th>状态</th><th v-if="bucket === 'rejected'">原因码</th><th></th></tr>
      </thead>
      <tbody>
        <tr v-for="draft in drafts" :key="draft.id">
          <td class="col-subject cell-primary" data-label="主题">{{ draft.subject || "（无主题）" }}</td>
          <td class="col-recipients" data-label="收件人">{{ draft.to.join("、") || "无" }}</td>
          <td class="nowrap" data-label="发件身份">{{ draft.from || "—" }}</td>
          <td class="nowrap" data-label="起草人">{{ draft.ownerEmail || "—" }}</td>
          <td class="nowrap tabular" data-label="创建时间">{{ formatTime(draft.createdAt) }}</td>
          <td class="cell-status" data-label="状态"><span class="status-badge" :class="statusClass(draft.status)">{{ statusLabel(draft.status) }}</span></td>
          <td v-if="bucket === 'rejected'" data-label="原因码">{{ draft.rejectReason ? (REASONS[draft.rejectReason] ?? draft.rejectReason) : "—" }}</td>
          <td class="nowrap cell-actions" data-label="操作"><router-link :to="`/mail/approvals/${encodeURIComponent(draft.id)}`">打开</router-link></td>
        </tr>
        <tr v-if="!drafts.length">
          <td :colspan="bucket === 'rejected' ? 8 : 7">
            {{ bucket === "pending" ? "没有等待你审批的草稿。" : bucket === "mine" ? "你还没有发起过草稿。" : "没有已拒绝的草稿。" }}
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
