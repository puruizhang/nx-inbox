<script setup lang="ts">
import { ref } from "vue";
import { useRouter } from "vue-router";
import { api } from "../api";
import AppIcon from "../components/AppIcon.vue";
import AuthShell from "./AuthShell.vue";

const router = useRouter();
const email = ref("");
const password = ref("");
const confirm = ref("");
const showPassword = ref(false);
const terms = ref(false);
const error = ref("");
const enabled = ref(true);
api<{ enabled: boolean }>("/api/auth/status").then((r) => (enabled.value = r.enabled));

async function submit() {
  error.value = "";
  if (password.value !== confirm.value) {
    error.value = "两次密码不一致";
    return;
  }
  try {
    const r = await api<{ requiresVerification: boolean; testCode?: string }>("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify({ email: email.value, password: password.value, terms: terms.value }),
    });
    sessionStorage.setItem("nx-inbox-verify", JSON.stringify({ email: email.value, code: r.testCode ?? "" }));
    router.push(r.requiresVerification ? "/verify" : "/");
  } catch (e) {
    error.value = (e as Error).message;
  }
}
</script>
<template>
  <AuthShell title="创建账号" subtitle="几步就好，连上邮箱后再开始收信。">
    <p v-if="!enabled" class="error" role="alert">当前未开放注册</p>
    <form v-else class="auth-form" @submit.prevent="submit">
      <label>
        邮箱
        <input v-model="email" type="email" required autocomplete="email" inputmode="email" />
      </label>
      <div class="field">
        <label for="signup-password">密码（至少 8 位）</label>
        <div class="password-field">
          <input
            id="signup-password"
            v-model="password"
            :type="showPassword ? 'text' : 'password'"
            minlength="8"
            required
            autocomplete="new-password"
          />
          <button
            type="button"
            class="password-toggle"
            :aria-pressed="showPassword"
            :aria-label="showPassword ? '隐藏密码' : '显示密码'"
            @click="showPassword = !showPassword"
          >
            <AppIcon :name="showPassword ? 'eye-off' : 'eye'" :size="16" />
          </button>
        </div>
      </div>
      <label>
        确认密码
        <input
          v-model="confirm"
          :type="showPassword ? 'text' : 'password'"
          minlength="8"
          required
          autocomplete="new-password"
        />
      </label>
      <label class="check"><input v-model="terms" type="checkbox" /> 我已阅读并同意服务条款与隐私政策</label>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="primary" :disabled="!terms">创建账号</button>
    </form>
    <p class="auth-foot">已有账号？<router-link to="/login">登录</router-link></p>
  </AuthShell>
</template>
