<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { api, downloadFile, formatBytes, protocolLabel, type Mailbox } from "../api";
import { createIdempotencyKey } from "../idempotency";
const route = useRoute();
const router = useRouter();
const mailboxes = ref<Mailbox[]>([]);
const mailboxId = ref("");
const replyToMessageId = ref("");
const replyToMailboxId = ref("");
const to = ref("");
const cc = ref("");
const bcc = ref("");
const subject = ref("");
const text = ref("");
const error = ref("");
const forwardWarning = ref("");
const loading = ref(false);
const files = ref<Array<{ name: string; contentType: string; size: number; contentBase64: string }>>([]);
const totalSize = computed(() => files.value.reduce((sum, file) => sum + file.size, 0));
const senders = computed(() => {
  const seen = new Set<string>();
  const rows: Mailbox[] = [];
  for (const box of mailboxes.value) {
    const key = box.connectionId || box.address || box.id;
    if (seen.has(key)) continue;
    const inbox = mailboxes.value.find((item) => (item.connectionId || item.address || item.id) === key && item.folderRole === "inbox") ?? box;
    seen.add(key);
    rows.push(inbox);
  }
  return rows;
});
const activeSender = computed(
  () => senders.value.find((box) => box.id === mailboxId.value) ?? null,
);
const useSignature = ref(true);
function syncSignatureDefault() {
  useSignature.value = activeSender.value?.signatureEnabled !== false;
}
watch(mailboxId, syncSignatureDefault);
function addresses(value: string) {
  return value
    .split(/[;,，；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result ?? "");
      resolve(value.slice(value.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
async function addFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  error.value = "";
  for (const file of Array.from(input.files ?? [])) {
    if (file.size > 10 * 1024 * 1024) {
      error.value = `附件「${file.name}」超过 10 MB 上限`;
      continue;
    }
    if (totalSize.value + file.size > 20 * 1024 * 1024) {
      error.value = "附件合计超过 20 MB 上限";
      break;
    }
    files.value.push({
      name: file.name,
      contentType: file.type || "application/octet-stream",
      size: file.size,
      contentBase64: await fileToBase64(file),
    });
  }
  input.value = "";
}
function removeFile(index: number) {
  files.value.splice(index, 1);
}
function senderFor(folderId: string): string {
  const folder = mailboxes.value.find((box) => box.id === folderId);
  if (!folder) return "";
  const key = folder.connectionId || folder.address || folder.id;
  return senders.value.find((box) => (box.connectionId || box.address || box.id) === key)?.id ?? "";
}
function sameConnection(leftId: string, rightId: string): boolean {
  if (!leftId || !rightId) return false;
  if (leftId === rightId) return true;
  const leftSender = senderFor(leftId);
  const rightSender = senderFor(rightId);
  return Boolean(leftSender && rightSender && leftSender === rightSender);
}
onMounted(async () => {
  mailboxId.value = String(
    route.query.mailboxId ?? localStorage.getItem("nx-inbox-mailbox") ?? "",
  );
  to.value = String(route.query.to ?? "");
  subject.value = String(route.query.subject ?? "");
  const reply = sessionStorage.getItem("nx-inbox-reply");
  if (reply) {
    sessionStorage.removeItem("nx-inbox-reply");
    const values = JSON.parse(reply) as {
      mailboxId: string;
      replyToMessageId?: string;
      to: string;
      subject: string;
      quote: string;
    };
    mailboxId.value = values.mailboxId;
    replyToMessageId.value = values.replyToMessageId ?? "";
    replyToMailboxId.value = values.mailboxId ?? "";
    to.value = values.to;
    subject.value = values.subject;
    text.value = `\n\n----- 原邮件 -----\n${values.quote}`;
  }
  const forward = sessionStorage.getItem("nx-inbox-forward");
  if (forward) {
    sessionStorage.removeItem("nx-inbox-forward");
    const values = JSON.parse(forward) as {
      mailboxId: string;
      messageId: string;
      subject: string;
      quote: string;
      skippedInfected?: string[];
      attachments: Array<{
        index?: number;
        name: string;
        contentType: string;
        size: number;
        downloadable?: boolean;
        scan?: { status?: string };
      }>;
    };
    mailboxId.value = values.mailboxId;
    subject.value = values.subject;
    text.value = `\n\n----- 转发原文 -----\n${values.quote}`;
    const excludedInfected = [...(values.skippedInfected ?? [])];
    const warnings: string[] = [];
    for (const file of values.attachments ?? []) {
      if (file.scan?.status === "infected") {
        if (!excludedInfected.includes(file.name)) excludedInfected.push(file.name);
        continue;
      }
      if (file.downloadable === false || file.index === undefined) {
        warnings.push(`附件「${file.name}」超过上限，未加入转发草稿`);
        continue;
      }
      try {
        const params = new URLSearchParams({ mailboxId: values.mailboxId });
        const downloaded = await downloadFile(
          `/api/mail/messages/${encodeURIComponent(values.messageId)}/attachments/${file.index}?${params}`,
        );
        const bytes = new Uint8Array(await downloaded.blob.arrayBuffer());
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        }
        const contentBase64 = btoa(binary);
        files.value.push({
          name: file.name,
          contentType: file.contentType,
          size: file.size,
          contentBase64,
        });
      } catch (exception) {
        const ex = exception as Error & { status?: number; payload?: { error?: string } };
        if (ex.status === 403 && ex.payload?.error === "infected_attachment") {
          if (!excludedInfected.includes(file.name)) excludedInfected.push(file.name);
        } else {
          warnings.push(ex.message);
        }
      }
    }
    if (excludedInfected.length) {
      warnings.unshift(`已自动排除检测到恶意软件的附件：${excludedInfected.join("、")}`);
    }
    if (warnings.length) {
      forwardWarning.value = warnings.join("；");
    }
  }
  try {
    mailboxes.value = (
      await api<{ mailboxes: Mailbox[] }>("/api/mail/mailboxes")
    ).mailboxes;
    mailboxId.value = senderFor(mailboxId.value) || senders.value[0]?.id || "";
    syncSignatureDefault();
  } catch (exception) {
    error.value = (exception as Error).message;
  }
});
async function prepare() {
  error.value = "";
  loading.value = true;
  try {
    const idempotencyKey = createIdempotencyKey();
    const keepReply = Boolean(
      replyToMessageId.value && sameConnection(mailboxId.value, replyToMailboxId.value),
    );
    const value = await api<{ draftId: string }>("/api/mail/drafts", {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({
        mailboxId: mailboxId.value,
        to: addresses(to.value),
        cc: addresses(cc.value),
        bcc: addresses(bcc.value),
        subject: subject.value,
        text: text.value,
        includeSignature: useSignature.value,
        ...(keepReply
          ? {
              replyToMessageId: replyToMessageId.value,
              ...(replyToMailboxId.value ? { replyToMailboxId: replyToMailboxId.value } : {}),
            }
          : {}),
        attachments: files.value.map((file) => ({
          name: file.name,
          contentType: file.contentType,
          contentBase64: file.contentBase64,
        })),
      }),
    });
    await router.push(`/mail/drafts/${encodeURIComponent(value.draftId)}`);
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    loading.value = false;
  }
}
</script>
<template>
  <div class="page-head">
    <div>
      <h1>草稿闸门</h1>
      <p>生成后需人工核对服务端快照，再单独确认。确认页不能再改附件。</p>
    </div>
  </div>
  <p v-if="forwardWarning" class="error" role="alert">{{ forwardWarning }}</p>
  <form class="compose" @submit.prevent="prepare">
    <label
      >发件邮箱<select v-model="mailboxId" required>
        <option v-for="box in senders" :key="box.id" :value="box.id">
          {{ box.address }} · {{ protocolLabel(box.provider) }}
        </option>
      </select></label
    ><label>收件人 *<input v-model="to" required autocomplete="email" /></label
    ><label>抄送<input v-model="cc" /></label
    ><label>密送<input v-model="bcc" /></label
    ><label>主题 *<input v-model="subject" required /></label
    ><label
      >纯文本正文 *<textarea v-model="text" required rows="9"></textarea>
    </label>
    <label class="attachment-field">附件
      <input type="file" multiple @change="addFiles" />
      <span class="muted">合计 {{ formatBytes(totalSize) }}，单个不超过 10 MB</span>
      <ul v-if="files.length" class="attachment-list">
        <li v-for="(file, index) in files" :key="`${file.name}-${index}`">
          {{ file.name }} <span class="muted">{{ formatBytes(file.size) }}</span>
          <button class="text-button" type="button" @click="removeFile(index)">移除</button>
        </li>
      </ul>
    </label>
    <div v-if="activeSender?.signature" class="signature-field">
      <div class="signature-field-head">
        <label class="signature-toggle">
          <input v-model="useSignature" type="checkbox" />
          <span>附加本邮箱签名（回复时置于本次正文末尾）</span>
        </label>
        <router-link class="signature-config-link" to="/settings/mailboxes">配置签名</router-link>
      </div>
      <pre v-if="useSignature" class="signature-preview">{{ activeSender.signature }}</pre>
    </div>
    <div v-else-if="activeSender" class="signature-field signature-empty">
      <span class="muted">当前邮箱未配置签名 · <router-link to="/settings/mailboxes">为当前邮箱配置签名</router-link></span>
    </div>
    <p v-if="error" class="error">{{ error }}</p>
    <button class="primary" :disabled="loading">
      {{ loading ? "正在生成…" : "生成草稿" }}
    </button>
  </form>
</template>
