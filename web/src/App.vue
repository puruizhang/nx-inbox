<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { api, invalidateMailboxListCache, protocolLabel, statusLabel, type Mailbox } from "./api";
import { useRoute, useRouter } from "vue-router";
import AppIcon from "./components/AppIcon.vue";
import { isAdmin, setCurrentUserRole } from "./session";
import { routeLoading } from "./motion";
import { useColorScheme } from "./theme";
const route = useRoute(); const router = useRouter();
const { toggleColorScheme } = useColorScheme();
const authRoutes = ["/login", "/signup", "/forgot", "/verify"];
const healthy = ref<boolean | null>(null);
const mailboxes = ref<Mailbox[]>([]);
const accountConnections = ref<Array<{ id: string; address: string; provider: string; status: string; enabled: boolean }>>([]);
const mailboxesLoaded = ref(false);
const selectedMailbox = ref(localStorage.getItem("nx-inbox-mailbox") ?? "");
const selectedConnection = ref(localStorage.getItem("nx-inbox-connection") ?? "");
const authError = ref(false);
const mailboxMenuOpen = ref(false);
const mailboxMenuRef = ref<HTMLElement | null>(null);
const mobileNavOpen = ref(false);
const FOLDER_ORDER = ["inbox", "sent", "drafts", "archive", "junk", "other"];
function connectionKey(box: Mailbox): string {
  return box.connectionId || box.id;
}
const connections = computed(() => {
  const map = new Map<string, { id: string; address: string; provider: string; status: string; enabled: boolean }>();
  for (const box of mailboxes.value) {
    const id = connectionKey(box);
    if (!map.has(id)) {
      map.set(id, {
        id,
        address: box.address,
        provider: box.provider,
        status: box.status,
        enabled: box.status !== "disabled",
      });
    }
  }
  for (const conn of accountConnections.value) {
    const provider = conn.provider === "microsoft" ? "outlook" : conn.provider;
    const existing = map.get(conn.id);
    if (existing) {
      existing.address = conn.address || existing.address;
      existing.provider = provider || existing.provider;
      existing.status = conn.status;
      existing.enabled = conn.enabled;
    } else {
      map.set(conn.id, { ...conn, provider });
    }
  }
  return [...map.values()];
});
const currentConnection = computed(() =>
  connections.value.find((conn) => conn.id === selectedConnection.value) ?? connections.value[0],
);
const visibleFolders = computed(() => {
  const id = currentConnection.value?.id;
  if (!id) return [];
  return mailboxes.value
    .filter((box) => connectionKey(box) === id)
    .toSorted((a, b) => {
      const left = FOLDER_ORDER.indexOf(a.folderRole ?? "other");
      const right = FOLDER_ORDER.indexOf(b.folderRole ?? "other");
      return (left < 0 ? 99 : left) - (right < 0 ? 99 : right) || a.displayName.localeCompare(b.displayName, "zh-CN");
    });
});
function folderLabel(box: Mailbox): string {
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
function folderIcon(box: Mailbox): string {
  const icons: Record<string, string> = {
    inbox: "inbox",
    sent: "send",
    drafts: "draft",
    archive: "archive",
    junk: "trash",
    other: "folder",
  };
  return icons[box.folderRole ?? "other"] ?? "folder";
}
function folderTone(box: Mailbox): string {
  const tones: Record<string, string> = {
    inbox: "tone-teal",
    sent: "tone-sky",
    drafts: "tone-amber",
    archive: "tone-indigo",
    junk: "tone-rose",
    other: "tone-slate",
  };
  return tones[box.folderRole ?? "other"] ?? "tone-slate";
}
const activeFolderBox = computed(() =>
  visibleFolders.value.find((box) => box.id === selectedMailbox.value),
);
const isInboxNavActive = computed(
  () =>
    route.path === "/mail" &&
    (!activeFolderBox.value || (activeFolderBox.value.folderRole ?? "inbox") === "inbox"),
);
async function health() {
  try {
    await fetch(publicUrlHealth());
    healthy.value = true;
  } catch {
    healthy.value = false;
  }
}
function publicUrlHealth() {
  return `${import.meta.env.BASE_URL.replace(/\/$/, "")}/health`;
}
async function loadMailboxes() {
  mailboxesLoaded.value = false;
  try {
    mailboxes.value = (
      await api<{ mailboxes: Mailbox[] }>("/api/mail/mailboxes")
    ).mailboxes;
    try {
      const account = await api<{
        mailboxes: Array<{ id: string; address: string; provider: string; status: string; enabled: boolean }>;
        oauth?: Array<{ id: string; address: string; provider: string; status: string; enabled: boolean }>;
      }>("/api/account/mailboxes");
      accountConnections.value = [...account.mailboxes, ...(account.oauth ?? [])];
    } catch {
      accountConnections.value = [];
    }
    if (!connections.value.some((conn) => conn.id === selectedConnection.value)) {
      selectedConnection.value = connections.value[0]?.id ?? "";
    }
    if (!visibleFolders.value.length) {
      clearSelectedFolder();
    } else if (!visibleFolders.value.some((box) => box.id === selectedMailbox.value)) {
      const inbox = visibleFolders.value.find((box) => box.folderRole === "inbox") ?? visibleFolders.value[0];
      if (inbox) applyFolder(inbox, false);
    }
    useRouteMailbox();
    mailboxesLoaded.value = true;
  } catch (e) {
    authError.value = (e as { status?: number }).status === 401;
  }
}
function isAuthRoute(path: string) {
  return authRoutes.includes(path);
}
function syncShellState(path: string, previousPath?: string) {
  if (isAuthRoute(path)) {
    authError.value = false;
    mailboxesLoaded.value = false;
    return;
  }
  const enteringShell =
    previousPath === undefined || isAuthRoute(previousPath);
  if (!enteringShell) return;
  authError.value = false;
  mailboxes.value = [];
  loadMailboxes();
}
function onConnectionsChanged() {
  if (isAuthRoute(route.path)) return;
  invalidateMailboxListCache();
  void loadMailboxes();
}
function clearSelectedFolder() {
  selectedMailbox.value = "";
  selectedConnection.value = "";
  localStorage.removeItem("nx-inbox-mailbox");
  localStorage.removeItem("nx-inbox-connection");
  localStorage.removeItem("nx-inbox-folder-label");
}
function applyFolder(box: Mailbox, notify = true) {
  selectedMailbox.value = box.id;
  selectedConnection.value = connectionKey(box);
  localStorage.setItem("nx-inbox-mailbox", box.id);
  localStorage.setItem("nx-inbox-connection", selectedConnection.value);
  localStorage.setItem("nx-inbox-folder-label", folderLabel(box));
  if (notify) {
    window.dispatchEvent(
      new CustomEvent("nx-inbox-mailbox-change", { detail: box.id }),
    );
  }
}
function closeMailboxMenu() {
  mailboxMenuOpen.value = false;
  mailboxMenuRef.value?.hidePopover?.();
}
function onMailboxMenuToggle(event: Event) {
  const state = (event as ToggleEvent).newState;
  mailboxMenuOpen.value = state === "open";
}
function chooseConnection(id: string) {
  selectedConnection.value = id;
  localStorage.setItem("nx-inbox-connection", id);
  const inbox = visibleFolders.value.find((box) => box.folderRole === "inbox") ?? visibleFolders.value[0];
  if (inbox) {
    applyFolder(inbox);
    if (route.path === "/mail" && route.query.mailboxId !== inbox.id) {
      void router.replace({ path: "/mail", query: { mailboxId: inbox.id } });
    }
  }
  closeMailboxMenu();
}
function chooseFolder(id: string) {
  const box = visibleFolders.value.find((item) => item.id === id);
  if (!box) return;
  mobileNavOpen.value = false;
  applyFolder(box);
  if (route.path !== "/mail" || route.query.mailboxId !== box.id) {
    void router.push({ path: "/mail", query: { mailboxId: box.id } });
  }
}
function openInbox() {
  mobileNavOpen.value = false;
  const inbox = visibleFolders.value.find((box) => box.folderRole === "inbox") ?? visibleFolders.value[0];
  if (inbox) {
    applyFolder(inbox);
    if (route.path !== "/mail" || route.query.mailboxId !== inbox.id) {
      void router.push({ path: "/mail", query: { mailboxId: inbox.id } });
    }
  }
}
async function logout() {
  clearSelectedFolder();
  setCurrentUserRole(null);
  try {
    await api("/api/auth/logout", { method: "POST" });
  } finally {
    await router.push("/login");
  }
}
function useRouteMailbox() {
  const id = route.query.mailboxId;
  if (typeof id !== "string" || !id) return;
  const box = mailboxes.value.find((item) => item.id === id);
  if (box) applyFolder(box, false);
}
function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && mobileNavOpen.value) {
    mobileNavOpen.value = false;
  }
}
onMounted(() => {
  health();
  window.addEventListener("nx-inbox-auth-error", showAuthError);
  window.addEventListener("nx-inbox-connections-changed", onConnectionsChanged);
  window.addEventListener("keydown", onKeydown);
});
watch(() => route.path, syncShellState, { immediate: true });
watch(() => route.fullPath, () => {
  mobileNavOpen.value = false;
});
watch(() => route.query.mailboxId, useRouteMailbox);
onUnmounted(() => {
  window.removeEventListener("nx-inbox-auth-error", showAuthError);
  window.removeEventListener("nx-inbox-connections-changed", onConnectionsChanged);
  window.removeEventListener("keydown", onKeydown);
});
function showAuthError() {
  if (!isAuthRoute(route.path)) authError.value = true;
}
</script>
<template>
  <router-view v-if="authRoutes.includes(route.path)" />
  <template v-else>
  <div class="app-shell">
    <a class="skip-link" href="#main-content">跳至主内容</a>
    <header class="topbar">
      <span class="route-progress" :class="{ active: routeLoading }" aria-hidden="true"></span>
      <button class="mobile-menu-btn" type="button" :aria-expanded="mobileNavOpen" aria-controls="app-sidebar" aria-label="打开导航菜单" @click="mobileNavOpen = !mobileNavOpen"><AppIcon :name="mobileNavOpen ? 'close' : 'menu'" :size="18" /></button>
      <router-link to="/mail" class="wordmark"><span>Nx</span><b>Nx Inbox</b></router-link><small>邮箱 MCP 中枢</small>
      <div class="topbar-spacer"></div>
      <div class="mailbox-switcher">
        <button class="mailbox-button" type="button" popovertarget="mailbox-menu" aria-haspopup="menu" aria-controls="mailbox-menu" :aria-expanded="mailboxMenuOpen"><AppIcon name="server" :size="16" /><i :class="currentConnection && currentConnection.enabled !== false ? 'health-dot' : 'health-dot off'" aria-hidden="true"></i><span>{{ currentConnection ? `${currentConnection.address} · ${protocolLabel(currentConnection.provider)} · ${statusLabel(currentConnection.status, currentConnection.enabled)}` : "尚未连接邮箱" }}</span><b aria-hidden="true">⌄</b></button>
        <div id="mailbox-menu" ref="mailboxMenuRef" popover="auto" class="mailbox-menu" role="menu" @toggle="onMailboxMenuToggle">
          <button v-for="conn in connections" :key="conn.id" type="button" role="menuitem" :class="{ active: conn.id === currentConnection?.id }" @click="chooseConnection(conn.id)"><AppIcon name="server" :size="16" /><span><b>{{ conn.address }}</b><small>{{ protocolLabel(conn.provider) }} · {{ statusLabel(conn.status, conn.enabled) }}</small></span><i :class="conn.enabled === false ? 'health-dot off' : 'health-dot'" aria-hidden="true"></i><AppIcon v-if="conn.id === currentConnection?.id" name="check" :size="14" /></button>
          <hr v-if="connections.length" /><router-link to="/onboarding/connect" role="menuitem" @click="closeMailboxMenu"><AppIcon name="plus" :size="16" />连接新邮箱</router-link><router-link to="/settings/mailboxes" role="menuitem" @click="closeMailboxMenu"><AppIcon name="settings" :size="16" />管理连接</router-link>
        </div>
      </div>
      <span v-if="authError" class="auth-warning" role="status" aria-live="polite">会话已过期</span>
      <button class="top-action theme-toggle" type="button" @click="toggleColorScheme">
        <span class="theme-option-dark"><AppIcon name="moon" :size="16" /><span class="visually-hidden">切换到暗色主题</span></span>
        <span class="theme-option-light"><AppIcon name="sun" :size="16" /><span class="visually-hidden">切换到亮色主题</span></span>
      </button>
      <router-link to="/settings/mailboxes" class="top-action"><AppIcon name="settings" :size="16" />设置</router-link><button class="top-action" type="button" @click="logout"><AppIcon name="logout" :size="16" />退出</button>
    </header>
    <div class="shell-body">
      <div v-if="mobileNavOpen" class="sidebar-backdrop" aria-hidden="true" @click="mobileNavOpen = false"></div>
      <nav id="app-sidebar" class="sidebar" :class="{ open: mobileNavOpen }" aria-label="主导航">
        <div class="sidebar-mobile-head">
          <span>导航菜单</span>
          <button type="button" class="sidebar-close-btn" aria-label="关闭导航菜单" @click="mobileNavOpen = false"><AppIcon name="close" :size="18" /></button>
        </div>
        <div class="nav-group">
          <h2>邮件</h2>
          <router-link to="/mail" active-class="" exact-active-class="" :class="{ 'router-link-active': isInboxNavActive }" @click="openInbox"><span class="nav-icon tone-teal"><AppIcon name="inbox" :size="15" /></span>收件箱</router-link>
          <router-link to="/mail/search"><span class="nav-icon tone-sky"><AppIcon name="search" :size="15" /></span>搜索</router-link>
          <router-link to="/mail/drafts" :class="{ 'router-link-active': route.path.startsWith('/mail/drafts') }"><span class="nav-icon tone-amber"><AppIcon name="clock" :size="15" /></span>待确认</router-link>
          <router-link to="/mail/approvals" :class="{ 'router-link-active': route.path.startsWith('/mail/approvals') }"><span class="nav-icon tone-indigo"><AppIcon name="check" :size="15" /></span>待我审批</router-link>
          <router-link to="/mail/compose"><span class="nav-icon tone-emerald"><AppIcon name="draft" :size="15" /></span>草稿闸门</router-link>
        </div>
        <div class="nav-group">
          <h2>设置</h2>
          <router-link to="/settings/mailboxes"><span class="nav-icon tone-teal"><AppIcon name="server" :size="15" /></span>邮箱连接</router-link>
          <router-link to="/settings/tokens"><span class="nav-icon tone-purple"><AppIcon name="key" :size="15" /></span>访问令牌</router-link>
          <router-link to="/settings/webhooks"><span class="nav-icon tone-cyan"><AppIcon name="webhook" :size="15" /></span>Webhook</router-link>
          <router-link to="/settings/devices"><span class="nav-icon tone-sky"><AppIcon name="smartphone" :size="15" /></span>移动设备</router-link>
        </div>
        <div v-if="isAdmin" class="nav-group">
          <h2>管理</h2>
          <router-link to="/settings/send"><span class="nav-icon tone-emerald"><AppIcon name="shield" :size="15" /></span>发送策略</router-link>
          <router-link to="/settings/members"><span class="nav-icon tone-blue"><AppIcon name="user" :size="15" /></span>成员</router-link>
          <router-link to="/admin"><span class="nav-icon tone-slate"><AppIcon name="lock" :size="15" /></span>审计</router-link>
        </div>
        <div class="nav-group">
          <h2>帮助</h2>
          <router-link to="/help/guide"><span class="nav-icon tone-amber"><AppIcon name="book" :size="15" /></span>使用说明</router-link>
          <router-link to="/help/ai"><span class="nav-icon tone-violet"><AppIcon name="sparkles" :size="15" /></span>在 AI 里使用</router-link>
        </div>
        <div class="nav-group">
          <h2>文件夹</h2>
          <button v-for="(box, idx) in visibleFolders" :key="box.id" type="button" class="folder-link" :style="{ '--stagger': Math.min(idx, 8) }" :class="{ active: route.path === '/mail' && box.id === selectedMailbox && !isInboxNavActive }" @click="chooseFolder(box.id)"><span class="nav-icon" :class="folderTone(box)"><AppIcon :name="folderIcon(box)" :size="15" /></span>{{ folderLabel(box) }}</button>
          <p v-if="!visibleFolders.length">{{ connections.length ? "此连接没有文件夹" : "连接后显示" }}</p>
        </div>
      </nav>
      <main id="main-content" class="main-canvas" tabindex="-1"><div v-if="route.path.startsWith('/mail') && mailboxesLoaded && !authError && !mailboxes.length" class="connect-reminder"><AppIcon name="warning" /><span><b>还没连接邮箱</b>连上之后，收件和搜索就能用了。</span><router-link class="primary button-link" to="/onboarding/connect">连接邮箱</router-link></div><router-view v-slot="{ Component }"><Transition name="route" mode="out-in"><div v-if="Component" :key="route.fullPath" class="route-view"><component :is="Component" /></div></Transition></router-view></main>
    </div>
    <footer class="statusbar">
      <i :class="healthy ? 'ok' : 'bad'"></i> GET /health
      {{ healthy ? "正常" : "未连接" }}
    </footer>
    <nav class="mobile-bottom-nav" aria-label="移动端快捷导航">
      <router-link to="/mail/drafts" active-class="" exact-active-class="" :class="{ active: route.path.startsWith('/mail/drafts') }"><AppIcon name="clock" :size="18" /><span>待确认</span></router-link>
      <router-link to="/mail/approvals" active-class="" exact-active-class="" :class="{ active: route.path.startsWith('/mail/approvals') }"><AppIcon name="check" :size="18" /><span>待审批</span></router-link>
      <router-link to="/mail" active-class="" exact-active-class="" :class="{ active: isInboxNavActive }" @click="openInbox"><AppIcon name="inbox" :size="18" /><span>收件</span></router-link>
      <button type="button" :class="{ active: mobileNavOpen }" :aria-expanded="mobileNavOpen" aria-controls="app-sidebar" @click="mobileNavOpen = !mobileNavOpen"><AppIcon :name="mobileNavOpen ? 'close' : 'menu'" :size="18" /><span>菜单</span></button>
    </nav>
  </div></template>
</template>
