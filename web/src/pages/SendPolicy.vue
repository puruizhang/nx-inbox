<script setup lang="ts">
import { onMounted, ref } from "vue";

import { api } from "../api";
import { isAdmin } from "../session";

type ConnectionPolicy = {
  mailboxId: string;
  address: string;
  ownerEmail: string;
  hourlyLimit: number | null;
  hourlyUsed: number;
  allowlistEnabled: boolean;
  allowlist: string[];
  limitText?: string;
  allowlistText?: string;
};

type Policy = {
  dryRun: boolean;
  dryRunOverridden: boolean;
  hourlyLimit: number;
  hourlyUsed: number;
  canEdit: boolean;
  instanceAllowlist: { enabled: boolean; addresses: string[] };
  connections: ConnectionPolicy[];
};

const policy = ref<Policy | null>(null);
const instanceText = ref("");
const error = ref("");
const toast = ref("");
const saving = ref(false);

function lines(value: string) {
  return value.split(/\n+/).map((item) => item.trim()).filter(Boolean);
}

async function load() {
  error.value = "";
  const result = await api<Policy>("/api/account/send-policy");
  for (const connection of result.connections) {
    connection.limitText = connection.hourlyLimit === null ? "" : String(connection.hourlyLimit);
    connection.allowlistText = connection.allowlist.join("\n");
  }
  instanceText.value = result.instanceAllowlist.addresses.join("\n");
  policy.value = result;
}

async function save() {
  if (!policy.value || saving.value) return;
  saving.value = true;
  error.value = "";
  toast.value = "";
  try {
    policy.value = await api<Policy>("/api/account/send-policy", {
      method: "POST",
      body: JSON.stringify({
        dryRun: policy.value.dryRun,
        instanceAllowlist: {
          enabled: policy.value.instanceAllowlist.enabled,
          addresses: lines(instanceText.value),
        },
        connections: policy.value.connections.map((connection) => ({
          mailboxId: connection.mailboxId,
          hourlyLimit: connection.limitText?.trim() ? Number(connection.limitText) : null,
          allowlistEnabled: connection.allowlistEnabled,
          allowlist: lines(connection.allowlistText ?? ""),
        })),
      }),
    });
    await load();
    toast.value = "已保存，对下一封确认生效";
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    saving.value = false;
  }
}

onMounted(() => {
  load().catch((exception: Error) => {
    error.value = exception.message;
  });
});
</script>
<template>
  <div class="page-head"><div><h1>发送策略</h1><p>dry-run、本小时配额和收件人允许名单。审计不记录邮件正文、主题、令牌或密码。</p></div></div>
  <nav class="settings-nav">
    <router-link to="/settings/mailboxes">邮箱连接</router-link>
    <router-link to="/settings/tokens">访问令牌</router-link>
    <router-link to="/settings/webhooks">Webhook</router-link>
    <router-link to="/settings/devices">移动设备</router-link>
    <router-link v-if="isAdmin" to="/settings/send">发送策略</router-link>
    <router-link v-if="isAdmin" to="/settings/members">成员</router-link>
  </nav>
  <p v-if="error" class="error">{{ error }}</p>
  <p v-if="toast" class="toast success" role="status">{{ toast }}</p>
  <form v-if="policy" class="policy-stack" @submit.prevent="save">
    <section class="policy-block">
      <h2>dry-run</h2>
      <label class="confirm"><input v-model="policy.dryRun" type="checkbox" :disabled="!policy.canEdit" />开启 dry-run。开启时确认不会真正提交。</label>
      <p class="page-note">{{ policy.dryRunOverridden ? "当前是实例覆盖值。" : "当前跟随环境变量。" }}确认页可以单独勾选「本次只做 dry-run」，那一次不会改这里的开关。</p>
    </section>
    <section class="policy-block">
      <h2>本小时配额</h2>
      <p>已用 {{ policy.hourlyUsed }} / 全局上限 {{ policy.hourlyLimit }}。某一连接填了覆盖上限后，从该连接提交时用覆盖值，并只计这只连接。</p>
      <div v-for="connection in policy.connections" :key="connection.mailboxId" class="stack-field">
        <b>{{ connection.address }}</b>
        <span>本连接已用 {{ connection.hourlyUsed }}{{ connection.hourlyLimit === null ? "，沿用全局上限" : ` / 覆盖上限 ${connection.hourlyLimit}` }}</span>
        <label>覆盖上限（留空则沿用全局）
          <input v-model="connection.limitText" inputmode="numeric" :disabled="!policy.canEdit" placeholder="例如 5" />
        </label>
      </div>
      <p v-if="!policy.connections.length" class="page-note">还没有已连接邮箱。</p>
    </section>
    <section class="policy-block">
      <h2>收件人允许名单</h2>
      <p class="page-note">名单未启用时，收件人只要格式正确即可。启用后，To、Cc、Bcc 里只要有名单外的地址就拒绝，不提交、不占配额。某只连接单独启用时，只用该连接的名单。</p>
      <label class="confirm"><input v-model="policy.instanceAllowlist.enabled" type="checkbox" :disabled="!policy.canEdit" />启用全实例名单</label>
      <label class="stack-field">全实例地址，每行一个
        <textarea v-model="instanceText" :disabled="!policy.canEdit" placeholder="alice@example.com"></textarea>
      </label>
      <div v-for="connection in policy.connections" :key="`${connection.mailboxId}-list`" class="stack-field">
        <label class="confirm"><input v-model="connection.allowlistEnabled" type="checkbox" :disabled="!policy.canEdit" />{{ connection.address }} 使用本连接名单</label>
        <textarea v-model="connection.allowlistText" :disabled="!policy.canEdit" placeholder="只允许这些地址"></textarea>
      </div>
    </section>
    <button class="primary" type="submit" :disabled="!policy.canEdit || saving">{{ saving ? "正在保存…" : "保存" }}</button>
    <p v-if="!policy.canEdit" class="page-note">只有管理员可以修改。你可以查看当前策略和自己的用量。</p>
  </form>
</template>
