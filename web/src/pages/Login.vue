<script setup lang="ts">
import { ref } from "vue";
import { useRouter } from "vue-router";
import { api } from "../api";
import AppIcon from "../components/AppIcon.vue";
import AuthShell from "./AuthShell.vue";

const router = useRouter();
const email = ref("");
const password = ref("");
const showPassword = ref(false);
const error = ref("");
const busy = ref(false);

async function submit() {
  busy.value = true;
  error.value = "";
  try {
    await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: email.value, password: password.value }),
    });
    router.push("/");
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <AuthShell title="登录">
    <form class="auth-form" @submit.prevent="submit">
      <label>
        邮箱
        <input v-model="email" type="email" required autocomplete="email" inputmode="email" />
      </label>
      <div class="field">
        <div class="label-row">
          <label for="login-password">密码</label>
          <router-link to="/forgot">忘记密码</router-link>
        </div>
        <div class="password-field">
          <input
            id="login-password"
            v-model="password"
            :type="showPassword ? 'text' : 'password'"
            required
            autocomplete="current-password"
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
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button class="primary" :disabled="busy">{{ busy ? "正在登录…" : "登录" }}</button>
    </form>
    <p class="auth-foot">还没有账号？<router-link to="/signup">创建账号</router-link></p>
  </AuthShell>
</template>
