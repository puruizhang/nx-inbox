<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { api, downloadFile, formatBytes, type Mailbox, type Message, type ThreadMessage } from "../api";
import { createIdempotencyKey } from "../idempotency";
import {
  evictCachedMessage,
  getFullMessage,
  getMailPreview,
  patchCachedMessage,
  rememberFullMessage,
  rememberMailPreview,
} from "../mail-preview";
import AppIcon from "../components/AppIcon.vue";

type PlainSegment = { type: "text"; text: string } | { type: "link"; text: string; href: string };
type PlainBlock = { kind: "body" | "quote" | "signature"; lines: PlainSegment[][] };

const AVATAR_TONES = ["tone-teal", "tone-indigo", "tone-amber", "tone-emerald", "tone-violet", "tone-sky"] as const;
const URL_RE = /https?:\/\/[^\s<>()[\]"']+/g;

const route = useRoute();
const router = useRouter();
const message = ref<Message | null>(null);
const thread = ref<ThreadMessage[]>([]);
const allMailboxes = ref<Mailbox[]>([]);
const destination = ref("");
const error = ref("");
const loading = ref(true);
const bodyLoading = ref(false);
const organizing = ref("");
const showDetails = ref(false);
const viewMode = ref<"html" | "text">("html");
const copiedSender = ref(false);
const toast = ref("");
let loadSeq = 0;
let toastTimer: number | undefined;
let copyTimer: number | undefined;

const backTarget = computed(() =>
  route.query.mailboxId ? { path: "/mail", query: { mailboxId: String(route.query.mailboxId) } } : "/mail",
);

const folders = computed(() => {
  const targetId = message.value?.mailboxId || String(route.query.mailboxId ?? "");
  const current = allMailboxes.value.find((box) => box.id === targetId);
  if (!current) return allMailboxes.value;
  return current.connectionId
    ? allMailboxes.value.filter((box) => box.connectionId === current.connectionId && box.id !== current.id)
    : allMailboxes.value.filter((box) => box.address === current.address && box.id !== current.id);
});

const hasHtml = computed(() => Boolean(message.value?.html?.trim()));
const hasText = computed(() => Boolean(message.value?.text?.trim()));
const canToggleMode = computed(() => hasHtml.value && hasText.value);
const showHtml = computed(() => hasHtml.value && (viewMode.value === "html" || !hasText.value));

function parseSender(raw: string): { name: string; email: string; initial: string; tone: string } {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(.*?)\s*<([^<>]+)>$/);
  const name = match ? match[1].trim().replace(/^["']|["']$/g, "") : "";
  const email = match ? match[2].trim() : trimmed;
  const label = name || email || "?";
  const initial = Array.from(label)[0]?.toUpperCase() || "?";
  let hash = 0;
  for (let i = 0; i < email.length; i += 1) hash = (hash * 31 + email.charCodeAt(i)) >>> 0;
  const tone = AVATAR_TONES[hash % AVATAR_TONES.length];
  return { name, email, initial, tone };
}

const sender = computed(() => parseSender(message.value?.from ?? ""));

const recipientSummary = computed(() => {
  const list = message.value?.to ?? [];
  if (!list.length) return "未指明收件人";
  const clean = list.map((item) => {
    const parsed = parseSender(item);
    return parsed.name || parsed.email;
  });
  return clean.length <= 2 ? clean.join("、") : `${clean.slice(0, 2).join("、")} 等 ${clean.length} 人`;
});

function friendlyLabel(label: string): string {
  const map: Record<string, string> = {
    inbox: "收件箱",
    sent: "已发送",
    "sent messages": "已发送",
    drafts: "草稿",
    archive: "归档",
    junk: "垃圾箱",
    spam: "垃圾箱",
    trash: "已删除",
  };
  return map[label.trim().toLowerCase()] ?? label;
}

const visibleLabels = computed(() =>
  [...new Set((message.value?.labels ?? []).filter(Boolean).map(friendlyLabel))],
);

function formatSmartTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const now = new Date();
  const hhmm = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return `今天 ${hhmm}`;
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${hhmm}`;
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hhmm}`;
}

function formatFullTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

function splitLinks(line: string): PlainSegment[] {
  const segments: PlainSegment[] = [];
  let cursor = 0;
  for (const match of line.matchAll(URL_RE)) {
    const index = match.index ?? 0;
    let url = match[0];
    while (/[.,;:!?)]$/.test(url) && !url.endsWith("()")) url = url.slice(0, -1);
    if (index > cursor) segments.push({ type: "text", text: line.slice(cursor, index) });
    segments.push({ type: "link", text: url, href: url });
    cursor = index + url.length;
  }
  if (cursor < line.length) segments.push({ type: "text", text: line.slice(cursor) });
  return segments.length ? segments : [{ type: "text", text: "" }];
}

const plainBlocks = computed<PlainBlock[]>(() => {
  const raw = (message.value?.text ?? "").replace(/\r\n?/g, "\n");
  if (!raw.trim()) return [];
  const rawLines = raw.split("\n");
  const blocks: PlainBlock[] = [];
  let inSignature = false;
  let blankStreak = 0;

  const pushLine = (kind: PlainBlock["kind"], line: string) => {
    const prev = blocks[blocks.length - 1];
    const parsed = splitLinks(line);
    if (prev && prev.kind === kind) prev.lines.push(parsed);
    else blocks.push({ kind, lines: [parsed] });
  };

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!inSignature && (rawLine === "-- " || trimmed === "--")) {
      inSignature = true;
      blankStreak = 0;
      continue;
    }
    if (inSignature) {
      if (!trimmed) {
        blankStreak += 1;
        if (blankStreak > 1) continue;
      } else {
        blankStreak = 0;
      }
      pushLine("signature", rawLine);
      continue;
    }
    if (/^\s*>/.test(rawLine)) {
      blankStreak = 0;
      pushLine("quote", rawLine.replace(/^\s*>\s?/, ""));
      continue;
    }
    if (!trimmed) {
      blankStreak += 1;
      if (blankStreak > 1) continue;
      if (blocks.length && blocks[blocks.length - 1].kind === "body") pushLine("body", "");
      continue;
    }
    blankStreak = 0;
    pushLine("body", rawLine);
  }
  for (const block of blocks) {
    while (block.lines.length > 1 && block.lines[block.lines.length - 1].every((seg) => !seg.text)) {
      block.lines.pop();
    }
  }
  return blocks;
});

function fileExt(name: string): { label: string; tone: string } {
  const ext = name.includes(".") ? name.split(".").pop()?.trim().toUpperCase().slice(0, 4) ?? "FILE" : "FILE";
  if (["PDF"].includes(ext)) return { label: ext, tone: "tone-rose" };
  if (["XLS", "XLSX", "CSV"].includes(ext)) return { label: ext, tone: "tone-emerald" };
  if (["DOC", "DOCX", "TXT", "MD"].includes(ext)) return { label: ext, tone: "tone-sky" };
  if (["PNG", "JPG", "JPEG", "GIF", "WEBP", "SVG"].includes(ext)) return { label: ext, tone: "tone-violet" };
  if (["ZIP", "RAR", "7Z", "TAR", "GZ"].includes(ext)) return { label: ext, tone: "tone-amber" };
  return { label: ext || "FILE", tone: "tone-slate" };
}

function scanBadge(status: string): { label: string; cls: string } {
  if (status === "clean") return { label: "未发现威胁", cls: "scan-ok" };
  if (status === "infected") return { label: "扫描发现威胁", cls: "scan-danger" };
  return { label: "扫描不可用", cls: "scan-muted" };
}

function showToast(text: string) {
  toast.value = text;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.value = ""), 2200);
}

async function copySenderEmail() {
  const email = sender.value.email;
  if (!email) return;
  try {
    await navigator.clipboard.writeText(email);
  } catch {
    const area = document.createElement("textarea");
    area.value = email;
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
  copiedSender.value = true;
  showToast(`已复制 ${email}`);
  window.clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => (copiedSender.value = false), 1500);
}

function scrollToSection(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function onHtmlBodyClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null;
  const anchor = target?.closest("a[href]") as HTMLAnchorElement | null;
  if (!anchor) return;
  const href = anchor.getAttribute("href")?.trim() ?? "";
  if (/^https?:\/\//i.test(href)) {
    event.preventDefault();
    window.open(href, "_blank", "noopener,noreferrer");
  }
}

function loadMailboxesInBackground() {
  if (allMailboxes.value.length) return;
  void api<{ mailboxes: Mailbox[] }>("/api/mail/mailboxes")
    .then((res) => {
      allMailboxes.value = res.mailboxes;
    })
    .catch(() => undefined);
}

function loadThreadInBackground(seq: number, fullMsg: Message) {
  const threadParams = new URLSearchParams();
  if (fullMsg.mailboxId) threadParams.set("mailboxId", fullMsg.mailboxId);
  void api<{ messages: ThreadMessage[] }>(
    `/api/mail/messages/${encodeURIComponent(fullMsg.id)}/thread?${threadParams}`,
  )
    .then((res) => {
      if (seq !== loadSeq) return;
      thread.value = res.messages;
      rememberFullMessage(fullMsg, res.messages);
    })
    .catch(() => undefined);
}

async function load() {
  const seq = ++loadSeq;
  error.value = "";
  loadMailboxesInBackground();

  const msgId = String(route.params.id);
  const queryMailbox = route.query.mailboxId ? String(route.query.mailboxId) : undefined;

  const fullHit = getFullMessage(msgId, queryMailbox);
  if (fullHit) {
    message.value = fullHit.message;
    viewMode.value = fullHit.message.html?.trim() ? "html" : "text";
    loading.value = false;
    bodyLoading.value = false;
    if (fullHit.thread) {
      thread.value = fullHit.thread;
    } else {
      loadThreadInBackground(seq, fullHit.message);
    }
    return;
  }

  const preview = getMailPreview(msgId, queryMailbox);
  if (preview) {
    message.value = preview;
    loading.value = false;
    bodyLoading.value = true;
  } else {
    loading.value = !message.value;
    bodyLoading.value = false;
  }

  try {
    const params = new URLSearchParams();
    if (queryMailbox) params.set("mailboxId", queryMailbox);
    const msgRes = await api<{ message: Message }>(
      `/api/mail/messages/${encodeURIComponent(msgId)}?${params}`,
    );
    if (seq !== loadSeq) return;
    message.value = msgRes.message;
    viewMode.value = msgRes.message.html?.trim() ? "html" : "text";
    loading.value = false;
    bodyLoading.value = false;
    rememberFullMessage(msgRes.message);
    loadThreadInBackground(seq, msgRes.message);
  } catch (exception) {
    if (seq !== loadSeq) return;
    error.value = (exception as Error).message;
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
      bodyLoading.value = false;
    }
  }
}

function previewThreadItem(item: ThreadMessage) {
  rememberMailPreview({
    id: item.id,
    mailboxId: item.mailboxId,
    subject: item.subject,
    from: item.from,
    receivedAt: item.receivedAt,
    labels: [],
    unread: item.unread,
    conversationId: item.conversationId,
  });
}

watch(
  () => [route.params.id, route.query.mailboxId],
  () => {
    message.value = null;
    thread.value = [];
    destination.value = "";
    showDetails.value = false;
    void load();
  },
);

onMounted(load);
onUnmounted(() => {
  window.clearTimeout(toastTimer);
  window.clearTimeout(copyTimer);
});

async function organize(action: "mark_read" | "archive" | "junk" | "star" | "unstar" | "move") {
  if (!message.value || organizing.value) return;
  if (action === "move" && !destination.value) {
    error.value = "先选择要移入的文件夹";
    return;
  }
  organizing.value = action;
  error.value = "";
  try {
    await api(`/api/mail/messages/${encodeURIComponent(message.value.id)}/organize`, {
      method: "POST",
      body: JSON.stringify({
        mailboxId: message.value.mailboxId,
        action,
        ...(action === "move" ? { destinationMailboxId: destination.value } : {}),
      }),
    });
    if (action === "mark_read" || action === "star" || action === "unstar") {
      const patch: Partial<Message> =
        action === "mark_read"
          ? { unread: false }
          : { starred: action === "star" };
      message.value = { ...message.value, ...patch };
      patchCachedMessage(message.value.id, patch);
      showToast(action === "mark_read" ? "已标为已读" : action === "star" ? "已添加星标" : "已取消星标");
    } else {
      evictCachedMessage(message.value.id);
      router.push(backTarget.value);
    }
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    organizing.value = "";
  }
}

async function calendarReply(response: "accept" | "decline" | "tentative") {
  if (!message.value || organizing.value) return;
  organizing.value = response;
  error.value = "";
  try {
    const prepared = await api<{ draftId: string }>("/api/mail/calendar-replies", {
      method: "POST",
      body: JSON.stringify({
        messageId: message.value.id,
        mailboxId: message.value.mailboxId,
        response,
        idempotency_key: createIdempotencyKey(),
      }),
    });
    router.push(`/mail/drafts/${prepared.draftId}`);
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    organizing.value = "";
  }
}

function reply() {
  if (!message.value) return;
  sessionStorage.setItem(
    "nx-inbox-reply",
    JSON.stringify({
      mailboxId: message.value.mailboxId,
      to: message.value.from,
      subject: `Re: ${message.value.subject}`,
      quote: message.value.text ?? "",
    }),
  );
  router.push({ path: "/mail/compose" });
}

function forward() {
  if (!message.value) return;
  sessionStorage.setItem(
    "nx-inbox-forward",
    JSON.stringify({
      mailboxId: message.value.mailboxId,
      messageId: message.value.id,
      subject: `Fwd: ${message.value.subject}`,
      quote: message.value.text ?? "",
      attachments: (message.value.attachments ?? []).map((file) => ({
        index: file.index,
        name: file.name,
        contentType: file.contentType,
        size: file.size,
        downloadable: file.downloadable,
      })),
    }),
  );
  router.push({ path: "/mail/compose" });
}

async function download(file: { index?: number; name: string }) {
  if (!message.value || file.index === undefined) return;
  error.value = "";
  try {
    const params = new URLSearchParams({ mailboxId: message.value.mailboxId });
    const result = await downloadFile(
      `/api/mail/messages/${encodeURIComponent(message.value.id)}/attachments/${file.index}?${params}`,
    );
    const url = URL.createObjectURL(result.blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = result.filename || file.name;
    link.click();
    URL.revokeObjectURL(url);
  } catch (exception) {
    error.value = (exception as Error).message;
  }
}
</script>

<template>
  <div class="read-shell">
    <p v-if="error" class="error">
      {{ error }} <button class="text-button" @click="load">重试</button>
    </p>

    <div v-if="loading && !message" class="read-skeleton" aria-label="正在加载邮件">
      <div class="skel-bar"></div>
      <div class="mail-sheet skel-sheet">
        <div class="skel-title"></div>
        <div class="skel-sender">
          <span class="skel-avatar"></span>
          <div class="skel-sender-lines">
            <span class="skel-line w-40"></span>
            <span class="skel-line w-60"></span>
          </div>
        </div>
        <div class="skel-body">
          <span class="skel-line w-95"></span>
          <span class="skel-line w-85"></span>
          <span class="skel-line w-90"></span>
          <span class="skel-line w-60"></span>
        </div>
      </div>
    </div>

    <template v-else-if="message">
      <header class="read-toolbar">
        <router-link :to="backTarget" class="secondary button-link read-back-btn">
          <AppIcon name="back" :size="15" />返回列表
        </router-link>

        <div class="read-toolbar-group">
          <button
            class="ghost-btn read-tool-btn"
            type="button"
            :disabled="!!organizing"
            @click="organize('mark_read')"
          >
            <AppIcon name="check" :size="15" />{{ organizing === "mark_read" ? "处理中…" : "已读" }}
          </button>
          <button
            class="ghost-btn read-tool-btn"
            :class="{ 'is-starred': message.starred }"
            type="button"
            :disabled="!!organizing"
            @click="organize(message.starred ? 'unstar' : 'star')"
          >
            <AppIcon name="star" :size="15" />{{ organizing === "star" || organizing === "unstar" ? "处理中…" : message.starred ? "取消星标" : "星标" }}
          </button>
          <button
            class="ghost-btn read-tool-btn"
            type="button"
            :disabled="!!organizing"
            @click="organize('archive')"
          >
            <AppIcon name="archive" :size="15" />{{ organizing === "archive" ? "处理中…" : "归档" }}
          </button>
          <button
            class="ghost-btn read-tool-btn"
            type="button"
            :disabled="!!organizing"
            @click="organize('junk')"
          >
            <AppIcon name="trash" :size="15" />{{ organizing === "junk" ? "处理中…" : "垃圾邮件" }}
          </button>
          <label class="read-move-group">
            <select v-model="destination" aria-label="选择目标文件夹">
              <option value="">移到文件夹…</option>
              <option v-for="box in folders" :key="box.id" :value="box.id">{{ box.displayName }}</option>
            </select>
            <button
              v-if="destination"
              class="secondary copy-mini"
              type="button"
              :disabled="!!organizing"
              @click="organize('move')"
            >
              移动
            </button>
          </label>
        </div>

        <div class="read-toolbar-spacer"></div>

        <div class="read-toolbar-primary">
          <button class="secondary" type="button" @click="reply">
            <AppIcon name="reply" :size="15" />回复草稿
          </button>
          <button class="primary" type="button" @click="forward">
            <AppIcon name="forward" :size="15" />转发
          </button>
        </div>
      </header>

      <article class="mail-sheet">
        <header class="mail-sheet-head">
          <div class="mail-subject-row">
            <h1 class="mail-subject">{{ message.subject || "（无主题）" }}</h1>
            <div class="mail-badges">
              <span v-for="label in visibleLabels" :key="label" class="mail-chip">
                <AppIcon name="folder" :size="12" />{{ label }}
              </span>
              <button
                v-if="message.attachments?.length"
                type="button"
                class="mail-chip mail-chip-action"
                @click="scrollToSection('mail-attachments')"
              >
                <AppIcon name="paperclip" :size="12" />{{ message.attachments.length }} 个附件
              </button>
              <button
                v-if="thread.length > 1"
                type="button"
                class="mail-chip mail-chip-action"
                @click="scrollToSection('mail-thread')"
              >
                <AppIcon name="mail" :size="12" />同一会话 · {{ thread.length }} 封
              </button>
            </div>
          </div>

          <div class="sender-bar">
            <span class="sender-avatar" :class="sender.tone" aria-hidden="true">{{ sender.initial }}</span>
            <div class="sender-main">
              <div class="sender-line">
                <b class="sender-name">{{ sender.name || sender.email }}</b>
                <span v-if="sender.name && sender.email" class="sender-addr">&lt;{{ sender.email }}&gt;</span>
                <button
                  v-if="sender.email"
                  type="button"
                  class="icon-copy-btn"
                  :title="`复制发件人 ${sender.email}`"
                  @click="copySenderEmail"
                >
                  <AppIcon :name="copiedSender ? 'check' : 'copy'" :size="13" />
                </button>
              </div>
              <div class="recipient-line">
                <span>发给 {{ recipientSummary }}</span>
                <button
                  type="button"
                  class="detail-toggle-btn"
                  :aria-expanded="showDetails"
                  @click="showDetails = !showDetails"
                >
                  {{ showDetails ? "收起详情" : "详情" }}
                  <AppIcon name="chevron" :size="13" :class="{ 'is-rotated': showDetails }" />
                </button>
              </div>
            </div>
            <time class="mail-time tabular" :datetime="message.receivedAt" :title="formatFullTime(message.receivedAt)">
              {{ formatSmartTime(message.receivedAt) }}
            </time>
          </div>

          <dl v-if="showDetails" class="mail-meta-drawer">
            <dt>发件人</dt>
            <dd>{{ message.from }}</dd>
            <dt>收件人</dt>
            <dd>{{ message.to?.join("、") || "—" }}</dd>
            <dt>接收时间</dt>
            <dd class="tabular">{{ formatFullTime(message.receivedAt) }}</dd>
            <dt>所属标签</dt>
            <dd>{{ visibleLabels.join("、") || "—" }}</dd>
          </dl>
        </header>

        <section v-if="message.calendar" class="calendar-card">
          <div class="calendar-card-head">
            <span class="calendar-badge tone-sky"><AppIcon name="calendar" :size="17" /></span>
            <div class="calendar-info">
              <h3>日历邀请 · {{ message.calendar.summary || "（无标题）" }}</h3>
              <p>
                <span>时间：{{ message.calendar.start || "时间未知" }}</span>
                <span>组织者：{{ message.calendar.organizer || "组织者未知" }}</span>
              </p>
            </div>
          </div>
          <div class="calendar-actions">
            <button class="primary" type="button" :disabled="!!organizing" @click="calendarReply('accept')">接受</button>
            <button class="secondary" type="button" :disabled="!!organizing" @click="calendarReply('tentative')">暂定</button>
            <button class="secondary" type="button" :disabled="!!organizing" @click="calendarReply('decline')">拒绝</button>
            <span class="calendar-hint">回复会生成待确认草稿，人工确认后才发出。</span>
          </div>
        </section>

        <div class="mail-view-bar">
          <span class="mail-trust-pill">
            <AppIcon name="shield" :size="13" />
            {{ showHtml ? "已消毒 HTML · 外链在新标签页打开，不传递来源" : "纯文本阅读模式 · 外链不受信任请谨慎点击" }}
          </span>
          <div v-if="canToggleMode" class="view-mode-switch" role="group" aria-label="正文显示模式">
            <button type="button" :class="{ active: viewMode === 'html' }" @click="viewMode = 'html'">富文本</button>
            <button type="button" :class="{ active: viewMode === 'text' }" @click="viewMode = 'text'">纯文本</button>
          </div>
        </div>

        <div class="mail-body-wrap">
          <div v-if="bodyLoading" class="body-inline-skeleton" aria-label="正在加载正文">
            <span class="skel-line w-95"></span>
            <span class="skel-line w-90"></span>
            <span class="skel-line w-85"></span>
            <span class="skel-line w-60"></span>
          </div>
          <div v-else-if="showHtml" class="html-body" v-html="message.html" @click="onHtmlBodyClick"></div>
          <div v-else-if="plainBlocks.length" class="plain-body">
            <template v-for="(block, bIdx) in plainBlocks" :key="bIdx">
              <blockquote v-if="block.kind === 'quote'" class="plain-quote">
                <p v-for="(line, lIdx) in block.lines" :key="lIdx" class="plain-line">
                  <template v-for="(seg, sIdx) in line" :key="sIdx">
                    <a v-if="seg.type === 'link'" :href="seg.href" target="_blank" rel="noopener noreferrer">{{ seg.text }}</a>
                    <template v-else>{{ seg.text }}</template>
                  </template>
                  <br v-if="line.length === 1 && !line[0].text" />
                </p>
              </blockquote>
              <div v-else-if="block.kind === 'signature'" class="plain-sig">
                <p v-for="(line, lIdx) in block.lines" :key="lIdx" class="plain-line">
                  <template v-for="(seg, sIdx) in line" :key="sIdx">
                    <a v-if="seg.type === 'link'" :href="seg.href" target="_blank" rel="noopener noreferrer">{{ seg.text }}</a>
                    <template v-else>{{ seg.text }}</template>
                  </template>
                </p>
              </div>
              <div v-else class="plain-para">
                <p v-for="(line, lIdx) in block.lines" :key="lIdx" class="plain-line">
                  <template v-for="(seg, sIdx) in line" :key="sIdx">
                    <a v-if="seg.type === 'link'" :href="seg.href" target="_blank" rel="noopener noreferrer">{{ seg.text }}</a>
                    <template v-else>{{ seg.text }}</template>
                  </template>
                  <br v-if="line.length === 1 && !line[0].text" />
                </p>
              </div>
            </template>
          </div>
          <p v-else class="mail-body-empty">这封邮件没有可显示的正文内容。</p>
        </div>

        <section v-if="message.attachments?.length" id="mail-attachments" class="mail-attachments-section">
          <div class="section-head">
            <h3><AppIcon name="paperclip" :size="15" />附件（{{ message.attachments.length }}）</h3>
          </div>
          <div class="attachment-grid">
            <div v-for="file in message.attachments" :key="`${file.index}-${file.name}`" class="attachment-card">
              <span class="attachment-ext" :class="fileExt(file.name).tone">{{ fileExt(file.name).label }}</span>
              <div class="attachment-meta">
                <b class="attachment-title" :title="file.name">{{ file.name }}</b>
                <div class="attachment-sub" :title="file.contentType || undefined">
                  <span>{{ formatBytes(file.size) }}</span>
                  <span v-if="file.scan" class="scan-pill" :class="scanBadge(file.scan.status).cls">
                    {{ scanBadge(file.scan.status).label }}<template v-if="file.scan.signature">（{{ file.scan.signature }}）</template>
                  </span>
                  <span
                    v-if="file.downloadable === false || (file.size ?? 0) > 10 * 1024 * 1024"
                    class="attachment-limit-pill"
                  >
                    超过 10 MB 上限，不提供下载
                  </span>
                </div>
              </div>
              <button
                v-if="file.downloadable !== false && (file.size ?? 0) <= 10 * 1024 * 1024"
                class="secondary copy-mini"
                type="button"
                @click="download(file)"
              >
                <AppIcon name="download" :size="14" />下载
              </button>
            </div>
          </div>
        </section>
      </article>

      <section v-if="thread.length > 1" id="mail-thread" class="thread-card">
        <div class="section-head">
          <h3><AppIcon name="mail" :size="15" />同一会话（{{ thread.length }} 封）</h3>
        </div>
        <div class="thread-items">
          <router-link
            v-for="item in thread"
            :key="item.id"
            class="thread-item"
            :class="{ current: item.id === message.id }"
            :to="`/mail/${encodeURIComponent(item.id)}?mailboxId=${encodeURIComponent(item.mailboxId)}`"
            @click="previewThreadItem(item)"
          >
            <span class="thread-dot" aria-hidden="true"></span>
            <div class="thread-item-main">
              <div class="thread-item-top">
                <b>{{ parseSender(item.from).name || item.from }}</b>
                <span v-if="item.id === message.id" class="thread-current-pill">当前查看</span>
                <time class="thread-item-time tabular">{{ formatSmartTime(item.receivedAt) }}</time>
              </div>
              <span class="thread-item-subject">{{ item.subject || "（无主题）" }}</span>
            </div>
          </router-link>
        </div>
      </section>
    </template>

    <Transition name="toast">
      <p v-if="toast" class="toast success" role="status"><AppIcon name="check" :size="15" />{{ toast }}</p>
    </Transition>
  </div>
</template>
