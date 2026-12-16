<script setup lang="ts">
import type { Message } from "../api";
import { rememberMailPreview } from "../mail-preview";
import AppIcon from "./AppIcon.vue";
defineProps<{
  messages: Message[];
  loading?: boolean;
  emptyText?: string;
  matchScope?: string;
}>();

const AVATAR_TONES = ["tone-teal", "tone-indigo", "tone-amber", "tone-emerald", "tone-sky", "tone-violet", "tone-rose"];
function avatarTone(sender: string): string {
  let hash = 0;
  for (let i = 0; i < sender.length; i += 1) {
    hash = (hash * 31 + sender.charCodeAt(i)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}
</script>
<template>
  <div class="mail-list">
    <div v-if="loading" class="skeleton-list">
      <div v-for="n in 5" :key="n" class="skeleton-row">
        <i></i><b></b><em></em>
      </div>
    </div>
    <div v-else-if="!messages.length" class="empty"><span class="empty-icon tone-teal"><AppIcon name="search" :size="28" /></span><h2>没有符合条件的邮件</h2><p>{{ emptyText ?? "换个关键词或时间再试试。" }}</p>
    </div>
    <router-link
      v-for="(message, idx) in messages"
      v-else
      :key="message.id"
      class="mail-row"
      :class="{ unread: message.unread }"
      :style="{ '--stagger': Math.min(idx, 10) }"
      :to="`/mail/${encodeURIComponent(message.id)}?mailboxId=${encodeURIComponent(message.mailboxId)}`"
      @click="rememberMailPreview(message)"
      ><i class="unread-cell"><span v-if="message.unread" class="unread-dot"></span></i><span class="avatar" :class="avatarTone(message.from)">{{ message.from.trim().slice(0,1).toUpperCase() }}</span><span class="mail-copy"><b class="sender">{{ message.from }}</b><strong class="subject">{{ message.subject }}</strong><small>{{ message.text?.replace(/\s+/g, " ").slice(0, 110) || "打开查看邮件内容" }}</small></span><span v-if="message.labels?.[0]" class="folder-tag"><AppIcon name="folder" :size="12" />{{ message.labels[0] }}</span><span class="mail-time">{{ new Date(message.receivedAt).toLocaleString("zh-CN") }}</span><span v-if="message.attachments?.length" class="clip-pill" :title="`${message.attachments.length} 个附件`"><AppIcon name="paperclip" :size="13" /><span>{{ message.attachments.length }}</span></span><span v-if="matchScope" class="scope-badge">{{ matchScope }}</span></router-link
    >
  </div>
</template>
