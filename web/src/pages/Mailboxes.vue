<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api, currentMcpUrl, invalidateMailboxListCache, type AccessConfig, type Mailbox } from "../api";
import AppIcon from "../components/AppIcon.vue";
import { isAdmin } from "../session";

type ConnectionItem = Pick<
  Mailbox,
  "id" | "address" | "provider" | "status" | "enabled" | "signature" | "signatureEnabled"
> & { source?: string; readOnly?: boolean };

const mailboxes = ref<ConnectionItem[]>([]);
const access = ref<AccessConfig | null>(null);
const error = ref("");
const showToken = ref(false);
const rotating = ref(false);
const savingDirectSend = ref(false);
const directSendNotice = ref("");
const editingSignatureId = ref("");
const signatureDraft = ref("");
const signatureEnabled = ref(true);
const savingSignature = ref(false);
const signatureError = ref("");
const signatureNotice = ref("");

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

async function toggleDirectSend(event: Event) {
  const input = event.target as HTMLInputElement;
  const next = input.checked;
  const current = Boolean(access.value?.mcpDirectSend);
  if (savingDirectSend.value || !access.value) {
    input.checked = current;
    return;
  }
  if (
    next &&
    !confirm(
      "开启后，你的个人访问令牌和所有命名令牌均可通过 MCP 两步流程（prepare_draft → send）直接发出你拥有确认权限的邮件，无需再到页面确认。原有 dry-run、白名单、小时配额和出站规则仍然生效。确定开启吗？",
    )
  ) {
    input.checked = current;
    return;
  }
  savingDirectSend.value = true;
  error.value = "";
  directSendNotice.value = "";
  try {
    const updated = await api<{ ok: true; mcpDirectSend: boolean; scopes: string[] }>("/api/account/mcp-direct-send", {
      method: "POST",
      body: JSON.stringify({ enabled: next }),
    });
    access.value = {
      ...access.value,
      mcpDirectSend: updated.mcpDirectSend,
      scopes: updated.scopes,
    };
    directSendNotice.value = updated.mcpDirectSend
      ? "已开启：你的个人访问令牌与所有命名令牌现已获得 MCP send 权限。"
      : "已关闭：你的所有 MCP 访问令牌已收回 send 权限，发信需回到页面确认。";
  } catch (e) {
    input.checked = current;
    error.value = (e as Error).message;
  } finally {
    savingDirectSend.value = false;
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
  if (!confirm("确认吊销此邮箱连接？")) return;
  error.value = "";
  try {
    await api(`/api/account/mailboxes/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (editingSignatureId.value === id) closeSignature();
    invalidateMailboxListCache();
    window.dispatchEvent(new CustomEvent("nx-inbox-connections-changed"));
    await load();
  } catch (e) {
    error.value = (e as Error).message;
  }
}

function openSignature(box: ConnectionItem) {
  if (editingSignatureId.value === box.id) {
    closeSignature();
    return;
  }
  editingSignatureId.value = box.id;
  signatureDraft.value = box.signature ?? "";
  signatureEnabled.value = box.signatureEnabled !== false;
  signatureError.value = "";
  signatureNotice.value = "";
}

function closeSignature() {
  editingSignatureId.value = "";
  signatureDraft.value = "";
  signatureEnabled.value = true;
  signatureError.value = "";
}

async function saveSignature(box: ConnectionItem) {
  savingSignature.value = true;
  signatureError.value = "";
  signatureNotice.value = "";
  try {
    const result = await api<{
      ok: true;
      connectionId: string;
      signature: string;
      signatureEnabled: boolean;
    }>(`/api/account/mailboxes/${encodeURIComponent(box.id)}/signature`, {
      method: "POST",
      body: JSON.stringify({
        signature: signatureDraft.value,
        enabled: signatureEnabled.value,
      }),
    });
    box.signature = result.signature;
    box.signatureEnabled = result.signatureEnabled;
    signatureDraft.value = result.signature;
    signatureEnabled.value = result.signatureEnabled;
    editingSignatureId.value = "";
    invalidateMailboxListCache();
    window.dispatchEvent(new CustomEvent("nx-inbox-connections-changed"));
    signatureNotice.value = result.signature
      ? result.signatureEnabled
        ? `已保存「${box.address}」的签名`
        : `已保存「${box.address}」的签名（当前默认关闭）`
      : `已清空「${box.address}」的签名`;
  } catch (e) {
    signatureError.value = (e as Error).message;
  } finally {
    savingSignature.value = false;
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
  error.value = "";
  try {
    await api(`/api/account/mailboxes/${encodeURIComponent(box.id)}/state`, {
      method: "POST",
      body: JSON.stringify({ enabled: enabling }),
    });
    invalidateMailboxListCache();
    window.dispatchEvent(new CustomEvent("nx-inbox-connections-changed"));
  } catch (e) {
    error.value = (e as Error).message;
  }
  await load();
}

onMounted(load);
</script>
<template>
  <div class="page-head"><div><h1>邮箱连接</h1><p>管理你自己的邮箱连接。</p></div><router-link class="primary button-link" to="/onboarding/connect"><AppIcon name="plus" :size="16" />连接邮箱</router-link></div>
  <nav class="settings-nav">
    <router-link to="/settings/mailboxes">邮箱连接</router-link>
    <router-link to="/settings/tokens">访问令牌</router-link>
    <router-link to="/settings/webhooks">Webhook</router-link>
    <router-link to="/settings/devices">移动设备</router-link>
    <router-link v-if="isAdmin" to="/settings/send">发送策略</router-link>
    <router-link v-if="isAdmin" to="/settings/members">成员</router-link>
  </nav>
  <router-link class="guide-entry" to="/help/ai"><span><AppIcon name="sparkles" :size="18" /></span><div><b>在 AI 里使用</b><p>{{ access?.mcpDirectSend ? "把邮箱接到 AI，列信、搜索、读信、写草稿，并已允许 MCP 两步直接发信。" : "把邮箱接到 AI，列信、搜索、读信、写草稿。发出仍要你确认。" }}</p></div><em></em><i class="secondary">查看引导</i></router-link>
  <section class="access-card">
    <div class="access-head">
      <div>
        <h2><AppIcon name="lock" :size="16" />接入配置</h2>
        <p>{{ access?.mcpDirectSend ? "这是你当前登录账号在本站的接入信息。你已开启 MCP 直接发信，个人与命名令牌均可调用 send 两步发信（原有出站护栏仍生效）；请只贴到自己的 AI 配置里。" : "这是你当前登录账号在本站的接入信息。默认只有 read、draft、organize 权限，发出仍要你在确认页勾选；请只贴到自己的 AI 配置里。" }}</p>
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
    <div class="mcp-send-inline">
      <div class="mcp-send-head">
        <b>MCP 直接发信</b>
        <span class="badge" :class="access?.mcpDirectSend ? 'tone-amber' : 'tone-slate'">{{ access?.mcpDirectSend ? "已开启" : "默认关闭" }}</span>
      </div>
      <label class="signature-toggle">
        <input
          type="checkbox"
          :checked="Boolean(access?.mcpDirectSend)"
          :disabled="savingDirectSend || !access"
          @change="toggleDirectSend"
        />
        <span>允许我的所有 MCP 访问令牌直接发信（沿用 prepare_draft → send 两步流程）</span>
      </label>
      <p>仅影响你当前账号的个人令牌与全部命名令牌；dry-run、收件人白名单、小时配额及出站规则校验全部保留。</p>
      <p v-if="directSendNotice" class="signature-notice" role="status">{{ directSendNotice }}</p>
    </div>
  </section>
  <p v-if="error" class="error">{{ error }}</p>
  <p v-if="signatureNotice" class="signature-notice" role="status">{{ signatureNotice }}</p>
  <div class="mailbox-list">
    <div v-for="box in mailboxes" :key="box.id" class="mailbox-entry">
      <div class="mailbox-item">
        <AppIcon name="server" :size="18" />
        <div><b>{{box.address}}</b><p>用户连接</p></div>
        <div class="mailbox-actions">
          <span :class="box.status === 'connected' ? 'status-ok' : 'status-warn'"><i class="health-dot"></i>{{ statusLabel(box.status) }}</span>
          <button
            class="secondary"
            type="button"
            :aria-expanded="editingSignatureId === box.id"
            @click="openSignature(box)"
          >{{ box.signature ? (box.signatureEnabled === false ? "签名（已关闭）" : "编辑签名") : "配置签名" }}</button>
          <button class="secondary" @click="toggle(box)">{{ box.enabled === false ? "启用" : "停用" }}</button>
          <button class="danger" @click="revoke(box.id)">吊销</button>
        </div>
      </div>
      <form v-if="editingSignatureId === box.id" class="mailbox-signature-panel" @submit.prevent="saveSignature(box)">
        <label class="signature-toggle">
          <input v-model="signatureEnabled" type="checkbox" />
          <span>默认附加到本邮箱草稿（回复时位于本次正文末尾）</span>
        </label>
        <label class="signature-field signature-editor-field">
          <span class="signature-field-label">
            <span>签名内容（纯文本）</span>
            <small class="muted tabular">{{ signatureDraft.length }} / 2000</small>
          </span>
          <textarea
            v-model="signatureDraft"
            rows="4"
            maxlength="2000"
            :placeholder="'例如：\n张三\n产品团队'"
          ></textarea>
        </label>
        <p v-if="signatureError" class="error">{{ signatureError }}</p>
        <div class="signature-panel-actions">
          <button class="primary" type="submit" :disabled="savingSignature">
            {{ savingSignature ? "正在保存…" : "保存签名" }}
          </button>
          <button class="secondary" type="button" :disabled="savingSignature" @click="closeSignature">取消</button>
        </div>
      </form>
    </div>
  </div>
</template>
