<script setup lang="ts">
import { onUnmounted, ref } from "vue";
import { useRouter } from "vue-router";
import { api } from "../api";
import AuthShell from "./AuthShell.vue";

const router = useRouter();
let saved: { email?: string; code?: string } = {};
try {
  saved = JSON.parse(sessionStorage.getItem("nx-inbox-verify") || "{}") as {
    email?: string;
    code?: string;
  };
} catch {
  saved = {};
}

const email = ref(saved.email || "");
const code = ref(saved.code || "");
const testCode = ref(saved.code || "");
const message = ref("");
const error = ref("");
const busy = ref(false);
const resending = ref(false);
const cooldown = ref(0);

let cooldownTimer: number | undefined;

function startCooldown(seconds = 60) {
  window.clearInterval(cooldownTimer);
  cooldown.value = seconds;
  cooldownTimer = window.setInterval(() => {
    if (cooldown.value <= 1) {
      cooldown.value = 0;
      window.clearInterval(cooldownTimer);
      cooldownTimer = undefined;
    } else {
      cooldown.value -= 1;
    }
  }, 1000);
}

async function submit() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  message.value = "";
  try {
    await api("/api/auth/verify", {
      method: "POST",
      body: JSON.stringify({ email: email.value, code: code.value }),
    });
    sessionStorage.removeItem("nx-inbox-verify");
    await router.push("/");
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}

async function resend() {
  if (resending.value || cooldown.value > 0) return;
  const targetEmail = email.value.trim();
  if (!targetEmail) {
    error.value = "请先填写需要验证的邮箱";
    return;
  }
  resending.value = true;
  error.value = "";
  message.value = "";
  try {
    const r = await api<{ ok: boolean; message?: string; testCode?: string }>(
      "/api/auth/verify/resend",
      {
        method: "POST",
        body: JSON.stringify({ email: targetEmail }),
      },
    );
    message.value = r.message || "验证码已重新发送";
    testCode.value = r.testCode ?? "";
    if (r.testCode) {
      code.value = r.testCode;
    }
    sessionStorage.setItem(
      "nx-inbox-verify",
      JSON.stringify({ email: targetEmail, code: r.testCode ?? "" }),
    );
    startCooldown(60);
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    resending.value = false;
  }
}

onUnmounted(() => {
  window.clearInterval(cooldownTimer);
});
</script>
<template>
  <AuthShell title="验证邮箱" subtitle="输入 6 位验证码完成验证">
    <form class="auth-form" @submit.prevent="submit">
      <label>
        邮箱
        <input v-model="email" type="email" required autocomplete="email" inputmode="email" />
      </label>
      <label>
        验证码
        <input v-model="code" inputmode="numeric" maxlength="6" required autocomplete="one-time-code" />
      </label>
      <p v-if="testCode" class="hint" role="status" aria-live="polite">测试模式验证码已展示：{{ testCode }}</p>
      <p v-if="message" class="hint" role="status" aria-live="polite">{{ message }}</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="primary" :disabled="busy">{{ busy ? "正在验证…" : "完成验证" }}</button>
      <button
        class="secondary"
        type="button"
        :disabled="resending || cooldown > 0"
        @click="resend"
      >
        {{ resending ? "正在重发…" : cooldown > 0 ? `重新发送验证码 (${cooldown}s)` : "重新发送验证码" }}
      </button>
    </form>
    <router-link to="/login">返回登录</router-link>
  </AuthShell>
</template>
