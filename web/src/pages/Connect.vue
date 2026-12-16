<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { api, invalidateMailboxListCache, publicUrl } from "../api";
import AuthShell from "./AuthShell.vue";
import AppIcon from "../components/AppIcon.vue";

type OauthConnection = { id: string; address: string; provider: string; status: string; enabled: boolean; tenant?: string };
type OauthCard = { configured: boolean; missing: string[]; tenant?: string; redirectPath?: string };

const router = useRouter();
const route = useRoute();
const host = ref("");
const port = ref(993);
const username = ref("");
const address = ref("");
const password = ref("");
const smtpHost = ref("");
const smtpPort = ref("");
const smtpUsername = ref("");
const error = ref("");
const connecting = ref(false);
const oauthNotice = ref("");
const oauthError = ref("");
const oauthList = ref<OauthConnection[]>([]);
const google = ref<OauthCard>({ configured: false, missing: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"] });
const microsoft = ref<OauthCard>({ configured: false, missing: ["MS_CLIENT_ID", "MS_CLIENT_SECRET", "MS_REDIRECT_URI"], tenant: "organizations" });
const outlook = ref<OauthCard>({ configured: false, missing: ["MS_CLIENT_ID", "MS_CLIENT_SECRET", "MS_REDIRECT_URI"], tenant: "consumers" });
const googleCallback = computed(() => publicUrl("/api/account/oauth/google/callback"));

function statusLabel(status: string): string {
  if (status === "needs_reauth") return "需要重新授权";
  if (status === "disabled") return "已停用";
  if (status === "connected") return "已连接";
  return "连接失败";
}
function providerLabel(conn: OauthConnection): string {
  if (conn.provider === "google") return "Google";
  if (conn.tenant === "consumers") return "Outlook.com";
  return "Microsoft 365";
}
async function beginOAuth(path: string) {
  oauthError.value = "";
  try {
    const result = await api<{ authorizeUrl: string }>(path);
    window.location.href = result.authorizeUrl;
  } catch (exception) {
    const payload = (exception as Error & { payload?: { error?: string; message?: string; missing?: string[] } }).payload;
    oauthError.value = payload?.message || (exception as Error).message;
  }
}
async function loadOauth() {
  try {
    const result = await api<{ oauth?: OauthConnection[] }>("/api/account/mailboxes");
    oauthList.value = result.oauth ?? [];
  } catch {}
  try {
    const status = await api<{ google: OauthCard; microsoft: OauthCard; outlookPersonal: OauthCard }>("/api/account/oauth/status");
    google.value = status.google;
    microsoft.value = status.microsoft;
    outlook.value = status.outlookPersonal;
  } catch {}
}
async function connect() {
  if (connecting.value) return;
  connecting.value = true;
  error.value = "";
  try {
    const result = await api<{ status?: string; message?: string }>("/api/account/connect", {
      method: "POST",
      body: JSON.stringify({
        host: host.value,
        port: port.value,
        username: username.value,
        address: address.value,
        password: password.value,
        smtp_host: smtpHost.value.trim(),
        smtp_port: smtpHost.value.trim() ? smtpPort.value : "",
        smtp_username: smtpUsername.value.trim(),
      }),
    });
    if (result.status === "error") {
      error.value = result.message || "连接失败：IMAP 连接或认证未通过";
      return;
    }
    invalidateMailboxListCache();
    window.dispatchEvent(new CustomEvent("nx-inbox-connections-changed"));
    await router.push("/mail");
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    connecting.value = false;
  }
}
async function later() {
  if (connecting.value) return;
  connecting.value = true;
  error.value = "";
  try {
    await api("/api/account/later", { method: "POST", body: "{}" });
    await router.push("/mail");
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    connecting.value = false;
  }
}
function reauth(conn: OauthConnection) {
  if (conn.provider === "google") return beginOAuth("/api/account/oauth/google/start");
  if (conn.tenant === "consumers") return beginOAuth("/api/account/oauth/outlook/start");
  return beginOAuth("/api/account/oauth/microsoft/start");
}
onMounted(() => {
  const provider = String(route.query.provider ?? "");
  if (route.query.oauth === "connected") {
    oauthNotice.value = provider === "google"
      ? "Google 邮箱已连接，可以进入收件箱了。"
      : provider === "outlook"
        ? "Outlook.com 已连接，可以进入收件箱了。"
        : "Microsoft 365 邮箱已连接，可以进入收件箱了。";
    invalidateMailboxListCache();
    window.dispatchEvent(new CustomEvent("nx-inbox-connections-changed"));
  } else if (route.query.oauth) oauthNotice.value = "连接未完成，请重新发起授权。";
  void loadOauth();
});
</script>
<template>
  <AuthShell title="连接邮箱" subtitle="IMAP 现在就能填。Google、Microsoft 365 和组织外的 Outlook.com 在客户自己的 OAuth 应用配好后可用；没配好时这里会写明缺哪些变量。" wide>
    <div class="steps"><span class="active"><b>1</b>选协议</span><i></i><span class="active"><b>2</b>填写连接</span><i></i><span><b>3</b>确认权限</span></div>
    <p v-if="oauthNotice" class="hint">{{ oauthNotice }}</p>
    <div class="protocol-grid">
      <button type="button" class="active" @click="beginOAuth('/api/account/oauth/microsoft/start')">
        <i class="protocol-shape squares"></i><span>Microsoft 365<small>组织租户 {{ microsoft.tenant || "organizations" }}</small></span><AppIcon name="check" :size="16" />
      </button>
      <button type="button" class="active" @click="beginOAuth('/api/account/oauth/outlook/start')">
        <i class="protocol-shape squares"></i><span>Outlook.com<small>个人租户 consumers</small></span><AppIcon name="check" :size="16" />
      </button>
      <button type="button" class="active" @click="beginOAuth('/api/account/oauth/google/start')">
        <i class="protocol-shape rings"></i><span>Google<small>Gmail / Workspace</small></span><AppIcon name="check" :size="16" />
      </button>
      <button type="button" class="active">
        <i class="protocol-shape server"><AppIcon name="server" :size="16" /></i><span>IMAP<small>当前可用</small></span><AppIcon name="check" :size="16" />
      </button>
    </div>
    <p class="hint">Google 回调须与 GOOGLE_REDIRECT_URI 完全一致，建议为当前站点的 {{ googleCallback }}。授权成功或失败都会回到本页。未配置时缺少：{{ google.missing.length ? google.missing.join("、") : "无" }}。</p>
    <p class="hint">Outlook.com（outlook.com / hotmail.com / live.com）走 consumers 端点，和 Microsoft 365 的组织租户不是同一条授权。Azure 应用要允许个人 Microsoft 账户。未配置时缺少：{{ outlook.missing.length ? outlook.missing.join("、") : "无" }}。</p>
    <p v-if="oauthError" class="error">{{ oauthError }}</p>
    <div v-if="oauthList.length" class="hint">
      <div v-for="conn in oauthList" :key="conn.id">
        {{ providerLabel(conn) }} {{ conn.address }}（{{ statusLabel(conn.status) }}）
        <button v-if="conn.status === 'needs_reauth'" class="text-action" type="button" @click="reauth(conn)">重新授权</button>
      </div>
    </div>
    <form class="auth-form connect-form" @submit.prevent="connect">
      <div class="form-grid">
        <label>IMAP 主机<input v-model="host" placeholder="imap.example.invalid" required /></label>
        <label>端口<input v-model.number="port" type="number" required /></label>
      </div>
      <label>邮箱地址<input v-model="address" type="email" required autocomplete="email" inputmode="email" /></label>
      <label>用户名<input v-model="username" required autocomplete="username" /></label>
      <label>密码<input v-model="password" type="password" required autocomplete="current-password" /></label>
      <div class="form-grid">
        <label>SMTP 主机（可选，填写后确认页可真实发送）<input v-model="smtpHost" placeholder="smtp.example.invalid" /></label>
        <label>SMTP 端口（可选，默认 465）<input v-model="smtpPort" type="number" min="1" max="65535" /></label>
      </div>
      <label>SMTP 用户名（可选，默认同 IMAP 用户名）<input v-model="smtpUsername" /></label>
      <p class="hint">权限：读取、搜索和生成草稿。没有直接发送权限，发出前会到确认页。SMTP 不单独保存密码，发送时使用上面填写的邮箱密码。</p>
      <div v-if="error" class="error"><p>{{ error }}</p><p>QQ 邮箱和 163 邮箱请使用授权码，而不是网页登录密码；端口用 993；用户名填写完整邮箱地址。页面不预填服务商主机名。</p></div>
      <button class="primary" :disabled="connecting">{{ connecting ? "正在连接…" : "连接并进入收件箱" }}</button>
      <button class="text-action" type="button" :disabled="connecting" @click="later">稍后连接</button>
    </form>
  </AuthShell>
</template>
