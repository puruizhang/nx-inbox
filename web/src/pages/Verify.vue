<script setup lang="ts">
import { ref } from "vue";
import { useRouter } from "vue-router";
import { api } from "../api";
import AuthShell from "./AuthShell.vue";

const router = useRouter();
const saved = JSON.parse(sessionStorage.getItem("nx-inbox-verify") || "{}");
const email = ref(saved.email || "");
const code = ref(saved.code || "");
const error = ref("");

async function submit() {
  try {
    await api("/api/auth/verify", {
      method: "POST",
      body: JSON.stringify({ email: email.value, code: code.value }),
    });
    sessionStorage.removeItem("nx-inbox-verify");
    router.push("/");
  } catch (e) {
    error.value = (e as Error).message;
  }
}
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
      <p v-if="code" class="hint" role="status" aria-live="polite">测试模式验证码已展示：{{ code }}</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="primary">完成验证</button>
    </form>
    <router-link to="/login">返回登录</router-link>
  </AuthShell>
</template>
