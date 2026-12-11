<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, currentMcpUrl, type AccessConfig, type Mailbox } from "../api";
import AppIcon from "../components/AppIcon.vue";
import { isAdmin } from "../session";

const mailboxes = ref<Array<Pick<Mailbox, "id" | "address" | "provider" | "status" | "enabled"> & { source?: string; readOnly?: boolean }>>([]);
const access = ref<AccessConfig | null>(null);
const error = ref("");
const showToken = ref(false);
const rotating = ref(false);

function mcpUrl(): string {
  return currentMcpUrl() || access.value?.mcpUrl || "";
}

async function load() {
  try {
    const [mailboxResult, accessResult] = await Promise.all([
      api<{ mailboxes: typeof mailboxes.value; oauth?: typeof mailboxes.value }>("/api/account/mailboxes"),
      api<AccessConfig>("/api/account/access-config"),
    ]);
    mailboxes.value = [...mailboxResult.mailboxes, ...(mailboxResult.oauth ?? [])];
    access.value = accessResult;
  } catch (e) {
    error.value = (e as Error).message;
  }
}

async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const area = document.createElement("textarea");
    area.value = value;
    area.readOnly = true;
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
}

async function rotate() {
  if (!confirm("重新生成后，旧令牌会立即失效。已配好的 AI 需要改成新令牌。")) return;
  rotating.value = true;
  try {
    access.value = await api<AccessConfig>("/api/account/access-config/rotate", { method: "POST" });
    showToken.value = true;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    rotating.value = false;
  }
}

async function revoke(id: string) {
  if (confirm("确认吊销此邮箱连接？")) {
    await api(`/api/account/mailboxes/${encodeURIComponent(id)}`, { method: "DELETE" });
    load();
  }
}

function statusLabel(status: string | undefined): string {
  if (status === "error") return "连接失败";
  if (status === "disabled") return "已停用";
  if (status === "needs_reauth") return "需要重新授权";
  if (status === "stub") return "示例邮箱";
  return "已连接";
}

async function toggle(box: { id: string; enabled?: boolean }) {
  const enabling = box.enabled === false;
  if (!confirm(enabling ? "确认启用此邮箱连接？" : "确认停用此邮箱连接？停用后 AI 工具将无法访问该邮箱。")) return;
  try {
    await api(`/api/account/mailboxes/${encodeURIComponent(box.id)}/state`, {
      method: "POST",
      body: JSON.stringify({ enabled: enabling }),
    });
  } catch (e) {
    error.value = (e as Error).message;
  }
  load();
}

onMounted(load);
</script>
<template>
  <div class="page-head"><div><h1>邮箱连接</h1><p>管理你自己的邮箱连接。</p></div><router-link class="primary button-link" to="/onboarding/connect"><AppIcon name="plus" :size="16" />连接邮箱</router-link></div>
  <nav class="settings-nav">
    <router-link to="/settings/mailboxes">邮箱连接</router-link>
    <router-link to="/settings/tokens">访问令牌</router-link>
    <router-link to="/settings/webhooks">Webhook</router-link>
    <router-link v-if="isAdmin" to="/settings/send">发送策略</router-link>
    <router-link v-if="isAdmin" to="/settings/members">成员</router-link>
  </nav>
  <router-link class="guide-entry" to="/help/ai"><span><AppIcon name="sparkles" :size="18" /></span><div><b>在 AI 里使用</b><p>把邮箱接到 AI，列信、搜索、读信、写草稿。发出仍要你确认。</p></div><em></em><i class="secondary">查看引导</i></router-link>
  <section class="access-card">
    <div class="access-head">
      <div>
        <h2><AppIcon name="lock" :size="16" />接入配置</h2>
        <p>这是你当前登录账号在本站的接入信息。令牌只有 read、draft、organize 权限，发出仍要你在确认页勾选；请只贴到自己的 AI 配置里。</p>
      </div>
      <router-link to="/help/ai" class="secondary button-link">查看引导</router-link>
    </div>
    <div class="placeholder-fields">
      <label>传输方式<span>Streamable HTTP</span></label>
      <label>接口<span>/mcp</span></label>
      <label>地址<span>{{ mcpUrl() }}</span><button v-if="mcpUrl()" class="secondary" type="button" @click="copyText(mcpUrl())">复制</button></label>
      <label>请求头<span>Authorization</span></label>
      <label>访问令牌<span>{{ showToken ? (access?.accessToken || "") : "••••••••••••" }}</span>
        <button class="secondary" type="button" @click="showToken=!showToken">{{ showToken ? "隐藏" : "查看令牌" }}</button>
        <button v-if="access?.accessToken" class="secondary" type="button" @click="copyText(access.accessToken)">复制令牌</button>
        <button class="secondary" type="button" :disabled="rotating" @click="rotate">重新生成</button>
      </label>
    </div>
  </section>
  <p v-if="error" class="error">{{ error }}</p>
  <div class="mailbox-list"><div v-for="box in mailboxes" :key="box.id" class="mailbox-item"><AppIcon name="server" :size="18" /><div><b>{{box.address}}</b><p>用户连接</p></div><div class="mailbox-actions"><span :class="box.status === 'connected' ? 'status-ok' : 'status-warn'"><i class="health-dot"></i>{{ statusLabel(box.status) }}</span><button class="secondary" @click="toggle(box)">{{ box.enabled === false ? "启用" : "停用" }}</button><button class="danger" @click="revoke(box.id)">吊销</button></div></div></div>
</template>
