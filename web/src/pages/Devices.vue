<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useRouter } from "vue-router";
import { api } from "../api";
import AppIcon from "../components/AppIcon.vue";
import { clearAuthState } from "../mail-preview";
import { renderQrSvg } from "../qr";
import { isAdmin, setCurrentUserRole } from "../session";

type PairResult = {
  ok: boolean;
  code: string;
  expiresAt: number;
  uri: string;
};

type SessionItem = {
  sessionId: string;
  clientType: "web" | "mobile";
  deviceName?: string | null;
  platform?: "ios" | "android" | "other" | "web";
  current: boolean;
  createdAt: string | null;
  lastSeenAt?: number | null;
  expiresAt: number | string;
};

const router = useRouter();
const pairInfo = ref<PairResult | null>(null);
const qrSvg = ref("");
const pairing = ref(false);
const pairError = ref("");
const copiedUri = ref(false);
const nowMs = ref(Date.now());

const sessions = ref<SessionItem[]>([]);
const loadingSessions = ref(true);
const sessionsError = ref("");
const revokingId = ref("");
const notice = ref("");

let countdownTimer: number | undefined;
let copyTimer: number | undefined;

const remainingSec = computed(() => {
  if (!pairInfo.value) return 0;
  return Math.max(0, Math.ceil((pairInfo.value.expiresAt - nowMs.value) / 1000));
});

const pairExpired = computed(() => Boolean(pairInfo.value) && remainingSec.value <= 0);

const countdownText = computed(() => {
  const total = remainingSec.value;
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
});

function stopCountdown() {
  if (countdownTimer !== undefined) {
    window.clearInterval(countdownTimer);
    countdownTimer = undefined;
  }
}

function startCountdown() {
  stopCountdown();
  nowMs.value = Date.now();
  countdownTimer = window.setInterval(() => {
    nowMs.value = Date.now();
    if (pairInfo.value && nowMs.value >= pairInfo.value.expiresAt) {
      stopCountdown();
    }
  }, 1000);
}

async function generatePair() {
  if (pairing.value) return;
  pairing.value = true;
  pairError.value = "";
  copiedUri.value = false;
  try {
    const res = await api<PairResult>("/api/auth/mobile/pair", {
      method: "POST",
      body: "{}",
    });
    pairInfo.value = res;
    qrSvg.value = renderQrSvg(res.uri, { ecc: "M", size: 220 });
    startCountdown();
  } catch (exception) {
    pairError.value = (exception as Error).message;
  } finally {
    pairing.value = false;
  }
}

async function copyPairUri() {
  if (!pairInfo.value?.uri) return;
  try {
    await navigator.clipboard.writeText(pairInfo.value.uri);
  } catch {
    const area = document.createElement("textarea");
    area.value = pairInfo.value.uri;
    area.readOnly = true;
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
  copiedUri.value = true;
  window.clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => {
    copiedUri.value = false;
  }, 2000);
}

function formatTime(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN", { hour12: false });
}

function clientLabel(session: SessionItem): string {
  return session.clientType === "mobile" ? "移动端 (Mobile)" : "网页端 (Web)";
}

function platformLabel(session: SessionItem): string {
  if (session.platform === "ios") return "iOS";
  if (session.platform === "android") return "Android";
  if (session.platform === "web") return "浏览器";
  return session.clientType === "mobile" ? "其他移动设备" : "Web";
}

function deviceTitle(session: SessionItem): string {
  const name = session.deviceName?.trim();
  if (name) return name;
  return session.clientType === "mobile" ? "Nx Inbox 移动客户端" : "网页会话";
}

async function loadSessions() {
  loadingSessions.value = true;
  sessionsError.value = "";
  try {
    const res = await api<{ sessions: SessionItem[] }>("/api/account/sessions");
    sessions.value = res.sessions ?? [];
  } catch (exception) {
    sessionsError.value = (exception as Error).message;
  } finally {
    loadingSessions.value = false;
  }
}

async function revokeSession(session: SessionItem) {
  if (revokingId.value) return;
  const promptText = session.current
    ? "确认吊销当前网页会话？吊销后你将立即退出登录。"
    : `确认吊销「${deviceTitle(session)}」的会话？该设备将立即失去访问权限。`;
  if (!confirm(promptText)) return;

  revokingId.value = session.sessionId;
  sessionsError.value = "";
  notice.value = "";
  try {
    await api(`/api/account/sessions/${encodeURIComponent(session.sessionId)}`, {
      method: "DELETE",
    });
    if (session.current) {
      clearAuthState();
      setCurrentUserRole(null);
      await router.push("/login");
      return;
    }
    notice.value = `已吊销「${deviceTitle(session)}」的会话`;
    await loadSessions();
  } catch (exception) {
    sessionsError.value = (exception as Error).message;
  } finally {
    revokingId.value = "";
  }
}

onMounted(() => {
  void loadSessions();
});

onUnmounted(() => {
  stopCountdown();
  window.clearTimeout(copyTimer);
});
</script>

<template>
  <div class="page-head">
    <div>
      <h1>移动设备</h1>
      <p>扫码将 Nx Inbox 移动客户端配对到当前账号，或查看并吊销已登录设备会话。</p>
    </div>
  </div>

  <nav class="settings-nav">
    <router-link to="/settings/mailboxes">邮箱连接</router-link>
    <router-link to="/settings/tokens">访问令牌</router-link>
    <router-link to="/settings/webhooks">Webhook</router-link>
    <router-link to="/settings/devices">移动设备</router-link>
    <router-link v-if="isAdmin" to="/settings/send">发送策略</router-link>
    <router-link v-if="isAdmin" to="/settings/members">成员</router-link>
  </nav>

  <section class="policy-block">
    <div class="devices-section-head">
      <div>
        <h2>移动端扫码配对</h2>
        <p>
          打开手机端 Nx Inbox 登录页，选择「扫码配对（推荐）」扫描下方一次性二维码；若无法扫码，也可复制配对链接粘贴到手机端。
        </p>
      </div>
      <button class="primary" type="button" :disabled="pairing" @click="generatePair">
        <AppIcon name="smartphone" :size="16" />
        {{ pairing ? "正在生成…" : pairInfo ? "重新生成二维码" : "生成配对二维码" }}
      </button>
    </div>

    <p v-if="pairError" class="error">{{ pairError }}</p>

    <div v-if="pairInfo" class="pair-card">
      <div class="pair-qr-box" :class="{ 'is-expired': pairExpired }">
        <div class="pair-qr-svg" v-html="qrSvg"></div>
        <div v-if="pairExpired" class="pair-qr-overlay">
          <span>已过期</span>
        </div>
      </div>

      <div class="pair-details">
        <div class="pair-status-row">
          <span class="status-badge" :class="pairExpired ? 'is-rejected' : 'is-sent'">
            {{ pairExpired ? "配对码已过期" : `有效倒计时 ${countdownText}` }}
          </span>
          <span class="muted tabular">过期时间：{{ formatTime(pairInfo.expiresAt) }}</span>
        </div>

        <p v-if="pairExpired" class="error">
          配对二维码已过期，请点击下方按钮重新生成。
        </p>
        <p v-else class="pair-guide">
          手机扫码后会先弹窗展示解析出的服务器主机与子路径，由你核对无误后再向服务端交换会话令牌。每个配对码仅可使用一次。
        </p>

        <div class="actions">
          <button
            v-if="pairExpired"
            class="primary"
            type="button"
            :disabled="pairing"
            @click="generatePair"
          >
            {{ pairing ? "正在生成…" : "重新生成" }}
          </button>
          <button
            v-else
            class="secondary"
            type="button"
            @click="copyPairUri"
          >
            <AppIcon :name="copiedUri ? 'check' : 'copy'" :size="15" />
            {{ copiedUri ? "已复制配对链接" : "复制配对链接" }}
          </button>
          <button
            v-if="!pairExpired"
            class="ghost-btn"
            type="button"
            :disabled="pairing"
            @click="generatePair"
          >
            <AppIcon name="refresh" :size="15" />换一个码
          </button>
        </div>
      </div>
    </div>

    <p v-else class="page-note">
      二维码完全在浏览器本地生成，不经过任何第三方接口。点击「生成配对二维码」开始。
    </p>
  </section>

  <section class="policy-block">
    <div class="devices-section-head">
      <div>
        <h2>已登录设备与会话</h2>
        <p>查看当前账号所有有效会话。吊销后对应设备会立即退出。</p>
      </div>
      <button class="secondary" type="button" :disabled="loadingSessions" @click="loadSessions">
        <AppIcon name="refresh" :size="15" :class="{ 'icon-spin': loadingSessions }" />刷新
      </button>
    </div>

    <p v-if="notice" class="signature-notice" role="status">{{ notice }}</p>
    <p v-if="sessionsError" class="error">
      {{ sessionsError }} <button class="link-button" type="button" @click="loadSessions">重试</button>
    </p>

    <div v-if="loadingSessions" class="table-skeleton" aria-label="正在读取会话列表">
      <div v-for="n in 3" :key="n" class="table-skel-row"><span></span><span></span><span></span><span></span></div>
    </div>

    <div v-else class="data-table-wrap">
      <table class="data-table responsive-cards">
        <thead>
          <tr>
            <th>设备</th>
            <th>类型</th>
            <th>状态</th>
            <th>创建时间</th>
            <th>过期时间</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="session in sessions" :key="session.sessionId">
            <td class="cell-primary" data-label="设备">
              <b>{{ deviceTitle(session) }}</b>
              <span class="device-platform-pill">{{ platformLabel(session) }}</span>
            </td>
            <td class="nowrap" data-label="类型">{{ clientLabel(session) }}</td>
            <td class="cell-status" data-label="状态">
              <span v-if="session.current" class="status-badge is-sent">当前会话</span>
              <span v-else class="status-badge is-prepared">在线有效</span>
            </td>
            <td class="nowrap tabular" data-label="创建时间">{{ formatTime(session.createdAt) }}</td>
            <td class="nowrap tabular" data-label="过期时间">{{ formatTime(session.expiresAt) }}</td>
            <td class="nowrap cell-actions" data-label="操作">
              <button
                class="danger"
                type="button"
                :disabled="revokingId === session.sessionId"
                @click="revokeSession(session)"
              >
                {{ revokingId === session.sessionId ? "吊销中…" : "吊销" }}
              </button>
            </td>
          </tr>
          <tr v-if="!sessions.length">
            <td colspan="6">暂无活跃会话。</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
