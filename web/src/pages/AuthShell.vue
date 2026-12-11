<script setup lang="ts">
import AppIcon from "../components/AppIcon.vue";
defineProps<{ title: string; subtitle?: string; wide?: boolean }>();
</script>
<template>
  <main class="auth-page">
    <section class="auth-left">
      <div class="auth-form-column auth-stagger" :class="{ wide }">
        <div class="auth-brand">
          <span>Nx</span>
          <div>
            <b>Nx Inbox</b>
            <small>自托管邮箱 MCP 中枢 · 发信人工确认</small>
          </div>
        </div>
        <h1>{{ title }}</h1>
        <p v-if="subtitle" class="auth-subtitle">{{ subtitle }}</p>
        <slot />
      </div>
    </section>
    <aside class="auth-aside" aria-hidden="true">
      <div class="aurora-field">
        <span class="aurora-orb orb-1"></span>
        <span class="aurora-orb orb-2"></span>
        <span class="aurora-orb orb-3"></span>
        <span class="auth-grid-beam"></span>
      </div>
      <div class="auth-aside-content">
        <div class="auth-live-pill">
          <i class="live-pulse"></i>
          <span>Streamable HTTP · MCP 中枢就绪</span>
        </div>
        <div class="auth-aside-mark">
          <span>Nx</span>
        </div>
        <h2>Nx Inbox</h2>
        <p>收件、搜索、读信与起草。真要发出前，永远由你确认一次。</p>
        <ul>
          <li style="--stagger: 0"><i><AppIcon name="inbox" :size="18" /></i><span>多协议邮箱统一收件</span></li>
          <li style="--stagger: 1"><i><AppIcon name="search" :size="18" /></i><span>原生 MCP 接入 AI 客户端</span></li>
          <li style="--stagger: 2"><i><AppIcon name="draft" :size="18" /></i><span>发出前人工审核确认</span></li>
        </ul>
      </div>
    </aside>
  </main>
</template>
