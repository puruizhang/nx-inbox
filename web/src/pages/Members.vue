<script setup lang="ts">
import { onMounted, ref } from "vue";

import { api } from "../api";
import { isAdmin } from "../session";

type Member = { id: string; email: string; role: string };
type MailboxColumn = { id: string; address: string; ownerId: string; ownerEmail: string };
type Grant = { userId: string; mailboxId: string; level: string };
type Matrix = {
  me: Member;
  canEdit: boolean;
  members: Member[];
  mailboxes: MailboxColumn[];
  grants: Grant[];
};

const LEVELS = [
  { value: "none", label: "无" },
  { value: "read", label: "读" },
  { value: "draft", label: "草稿" },
  { value: "organize", label: "整理" },
  { value: "confirm", label: "确认" },
];

const matrix = ref<Matrix | null>(null);
const error = ref("");

function cell(userId: string, mailbox: MailboxColumn) {
  if (mailbox.ownerId === userId) return "confirm";
  return matrix.value?.grants.find((grant) => grant.userId === userId && grant.mailboxId === mailbox.id)?.level ?? "none";
}

async function load() {
  matrix.value = await api<Matrix>("/api/account/members");
}

async function setRole(member: Member, role: string) {
  error.value = "";
  try {
    await api(`/api/account/members/${encodeURIComponent(member.id)}/role`, {
      method: "POST",
      body: JSON.stringify({ role }),
    });
    await load();
  } catch (exception) {
    error.value = (exception as Error).message;
    await load().catch(() => undefined);
  }
}

async function setGrant(member: Member, mailbox: MailboxColumn, level: string) {
  error.value = "";
  try {
    await api("/api/account/grants", {
      method: "POST",
      body: JSON.stringify({ userId: member.id, mailboxId: mailbox.id, level }),
    });
    await load();
  } catch (exception) {
    error.value = (exception as Error).message;
    await load().catch(() => undefined);
  }
}

onMounted(() => {
  load().catch((exception: Error) => {
    error.value = exception.message;
  });
});
</script>
<template>
  <div class="page-head"><div><h1>成员与邮箱</h1><p>成员是已在本实例注册的登录账号。格子只有无、读、草稿、整理、确认，没有代发。确认表示可以批准该邮箱上的待发草稿。</p></div></div>
  <nav class="settings-nav">
    <router-link to="/settings/mailboxes">邮箱连接</router-link>
    <router-link to="/settings/tokens">访问令牌</router-link>
    <router-link to="/settings/webhooks">Webhook</router-link>
    <router-link to="/settings/devices">移动设备</router-link>
    <router-link v-if="isAdmin" to="/settings/send">发送策略</router-link>
    <router-link v-if="isAdmin" to="/settings/members">成员</router-link>
  </nav>
  <p v-if="error" class="error">{{ error }}</p>
  <section v-if="matrix" class="policy-block">
    <h2>成员</h2>
    <div class="data-table-wrap">
      <table class="data-table">
        <thead><tr><th>登录邮箱</th><th>角色</th></tr></thead>
        <tbody>
          <tr v-for="member in matrix.members" :key="member.id">
            <td>{{ member.email }}</td>
            <td>
              <select :value="member.role" :disabled="!matrix.canEdit" @change="setRole(member, ($event.target as HTMLSelectElement).value)">
                <option value="member">成员</option>
                <option value="approver">审批人</option>
                <option value="admin">管理员</option>
              </select>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="!matrix.canEdit" class="page-note">只有管理员可以修改角色和矩阵。</p>
  </section>
  <section v-if="matrix" class="policy-block">
    <h2>邮箱矩阵</h2>
    <p v-if="!matrix.mailboxes.length" class="page-note">还没有已连接邮箱。</p>
    <div v-else class="data-table-wrap">
      <table class="data-table matrix-table">
        <thead>
          <tr>
            <th>成员</th>
            <th v-for="mailbox in matrix.mailboxes" :key="mailbox.id">{{ mailbox.address }}<br /><small>{{ mailbox.ownerEmail }}</small></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="member in matrix.members" :key="member.id">
            <td>{{ member.email }}</td>
            <td v-for="mailbox in matrix.mailboxes" :key="mailbox.id">
              <select
                :value="cell(member.id, mailbox)"
                :disabled="!matrix.canEdit || mailbox.ownerId === member.id"
                @change="setGrant(member, mailbox, ($event.target as HTMLSelectElement).value)"
              >
                <option v-for="level in LEVELS" :key="level.value" :value="level.value">{{ level.label }}</option>
              </select>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
