<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import AppIcon from "../components/AppIcon.vue";
import { useColorScheme } from "../theme";

defineProps<{ title: string; subtitle?: string; wide?: boolean }>();
const { toggleColorScheme } = useColorScheme();

const asideRef = ref<HTMLElement | null>(null);
let rect: DOMRect | null = null;
let resizeObserver: ResizeObserver | null = null;

function onPointerMove(event: PointerEvent) {
  const el = asideRef.value;
  if (!el) return;
  if (!rect) rect = el.getBoundingClientRect();
  const x = ((event.clientX - rect.left) / rect.width) * 100;
  const y = ((event.clientY - rect.top) / rect.height) * 100;
  el.style.setProperty("--mouse-x", `${x.toFixed(2)}%`);
  el.style.setProperty("--mouse-y", `${y.toFixed(2)}%`);
}

onMounted(() => {
  const el = asideRef.value;
  if (!el || typeof ResizeObserver === "undefined") return;
  rect = el.getBoundingClientRect();
  resizeObserver = new ResizeObserver(() => {
    rect = el.getBoundingClientRect();
  });
  resizeObserver.observe(el);
});

onUnmounted(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});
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
          <button class="top-action theme-toggle" type="button" style="margin-inline-start: auto" @click="toggleColorScheme">
            <span class="theme-option-dark"><AppIcon name="moon" :size="16" /><span class="visually-hidden">切换到暗色主题</span></span>
            <span class="theme-option-light"><AppIcon name="sun" :size="16" /><span class="visually-hidden">切换到亮色主题</span></span>
          </button>
        </div>
        <div class="auth-card">
          <h1>{{ title }}</h1>
          <p v-if="subtitle" class="auth-subtitle">{{ subtitle }}</p>
          <slot />
        </div>
      </div>
    </section>
    <aside ref="asideRef" class="auth-aside" aria-hidden="true" @pointermove="onPointerMove">
      <div class="aurora-field">
        <span class="aurora-orb orb-1"></span>
        <span class="aurora-orb orb-2"></span>
        <span class="aurora-orb orb-3"></span>
        <span class="auth-grid-beam"></span>
        <span class="auth-grid-reveal"></span>
      </div>
      <div class="auth-aside-content">
        <div class="auth-live-pill">
          <i class="live-pulse"></i>
          <span>Streamable HTTP · MCP 中枢在线</span>
        </div>

        <div class="auth-hub-stage">
          <div class="hub-orbit-ring ring-outer"><i class="orbit-node"></i></div>
          <div class="hub-orbit-ring ring-inner"><i class="orbit-node"></i></div>
          <div class="auth-aside-mark">
            <span>Nx</span>
          </div>
        </div>

        <h2>Nx Inbox</h2>
        <p>收件、搜索、读信与起草。真要发出前，永远由你确认一次。</p>

        <div class="auth-topology">
          <div class="topo-node">
            <i class="topo-icon tone-teal"><AppIcon name="mail" :size="15" /></i>
            <div>
              <b>多协议邮箱</b>
              <small>IMAP / OAuth</small>
            </div>
          </div>

          <svg class="topo-link" viewBox="0 0 64 24" fill="none">
            <path class="topo-track" d="M2 12 H62" />
            <path class="topo-beam" d="M2 12 H62" />
            <circle class="topo-packet" r="2.6" cy="12" cx="2" />
          </svg>

          <div class="topo-node topo-core">
            <i class="topo-icon tone-cyan"><AppIcon name="sparkles" :size="15" /></i>
            <div>
              <b>MCP 中枢</b>
              <small>实时代理</small>
            </div>
          </div>

          <svg class="topo-link" viewBox="0 0 64 24" fill="none">
            <path class="topo-track" d="M2 12 H62" />
            <path class="topo-beam topo-beam-b" d="M2 12 H62" />
            <circle class="topo-packet topo-packet-b" r="2.6" cy="12" cx="2" />
          </svg>

          <div class="topo-node">
            <i class="topo-icon tone-indigo"><AppIcon name="shield" :size="15" /></i>
            <div>
              <b>人工闸门</b>
              <small>确认后发送</small>
            </div>
          </div>
        </div>

        <ul>
          <li style="--stagger: 0">
            <i><AppIcon name="inbox" :size="17" /></i>
            <span>多协议邮箱统一收件</span>
            <kbd>IMAP · Graph</kbd>
          </li>
          <li style="--stagger: 1">
            <i><AppIcon name="search" :size="17" /></i>
            <span>原生 MCP 接入 AI 客户端</span>
            <kbd>JSON-RPC</kbd>
          </li>
          <li style="--stagger: 2">
            <i><AppIcon name="draft" :size="17" /></i>
            <span>发出前人工审核确认</span>
            <kbd>Send Gate</kbd>
          </li>
        </ul>
      </div>
    </aside>
  </main>
</template>
