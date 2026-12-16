<script setup lang="ts">
import { ref } from "vue";
import { api } from "../api";
import AuthShell from "./AuthShell.vue";

const email = ref("");
const code = ref("");
const testCode = ref("");
const password = ref("");
const sent = ref(false);
const message = ref("");
const error = ref("");
const busy = ref(false);

async function request() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  message.value = "";
  try {
    const r = await api<{ message: string; testCode?: string }>("/api/auth/forgot", {
      method: "POST",
      body: JSON.stringify({ email: email.value }),
    });
    message.value = r.message;
    testCode.value = r.testCode ?? "";
    code.value = r.testCode ?? "";
    sent.value = true;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}

async function reset() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await api("/api/auth/reset", {
      method: "POST",
      body: JSON.stringify({ email: email.value, code: code.value, password: password.value }),
    });
    testCode.value = "";
    message.value = "密码已重置，请返回登录";
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <AuthShell title="找回密码" subtitle="不会透露邮箱是否已注册">
    <form class="auth-form" @submit.prevent="sent ? reset() : request()">
      <label>
        邮箱
        <input v-model="email" type="email" required autocomplete="email" inputmode="email" />
      </label>
      <template v-if="sent">
        <label>
          重置码
          <input v-model="code" required autocomplete="one-time-code" />
        </label>
        <label>
          新密码
          <input v-model="password" type="password" minlength="8" required autocomplete="new-password" />
        </label>
      </template>
      <p v-if="message" class="hint" role="status" aria-live="polite">
        {{ message }}<span v-if="testCode"> 测试模式重置码：{{ testCode }}</span>
      </p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="primary" :disabled="busy">{{ busy ? "正在提交…" : sent ? "设置新密码" : "发送重置指引" }}</button>
    </form>
    <router-link to="/login">返回登录</router-link>
  </AuthShell>
</template>
