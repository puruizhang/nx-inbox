<script setup lang="ts">
import { onMounted, ref } from "vue";

import { api, type Mailbox } from "../api";
import { isAdmin } from "../session";

type NamedToken = {
  id: string;
  name: string;
  profile: string;
  mailboxIds: string[];
  createdAt: string;
  secret?: string;
};

const PROFILE_LABELS: Record<string, string> = {
  readonly: "只读",
  draft: "可草稿",
  organize: "可整理",
};

const PROFILE_TONES: Record<string, string> = {
  readonly: "tone-teal",
  draft: "tone-sky",
  organize: "tone-indigo",
};
type MailboxOption = Pick<Mailbox, "id" | "address"> & { shared?: boolean };
const tokens = ref<NamedToken[]>([]);
const mailboxes = ref<MailboxOption[]>([]);
const name = ref("");
const profile = ref("readonly");
const selected = ref<string[]>([]);
const revealed = ref("");
const error = ref("");
const creating = ref(false);
const mcpDirectSend = ref(false);
const directSendLoaded = ref(false);
const savingDirectSend = ref(false);
const directSendNotice = ref("");

function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}
function mailboxLabel(id: string) {
  const box = mailboxes.value.find((item) => item.id === id);
  if (!box) return id;
  return box.shared ? `${box.address}（共享）` : box.address;
}

async function load() {
  const [tokenResult, mailboxResult, directSendResult] = await Promise.all([
    api<{ tokens: NamedToken[] }>("/api/account/access-tokens"),
    api<{ mailboxes: MailboxOption[]; oauth?: MailboxOption[]; shared?: MailboxOption[] }>("/api/account/mailboxes"),
    api<{ mcpDirectSend: boolean }>("/api/account/mcp-direct-send"),
  ]);
  tokens.value = tokenResult.tokens;
  mcpDirectSend.value = Boolean(directSendResult.mcpDirectSend);
  directSendLoaded.value = true;
  mailboxes.value = [...mailboxResult.mailboxes, ...(mailboxResult.oauth ?? [])];
  const seen = new Set(mailboxes.value.map((box) => box.id));
  const shared = (mailboxResult.shared ?? [])
    .filter((item) => item.id && !seen.has(item.id) && (seen.add(item.id), true))
    .map((item) => ({ ...item, shared: true }));
  if (shared.length) {
    mailboxes.value = [...mailboxes.value, ...shared];
  }
  if (!selected.value.length && mailboxes.value[0]) selected.value = [mailboxes.value[0].id];
}

async function createToken() {
  if (creating.value) return;
  creating.value = true;
  error.value = "";
  revealed.value = "";
  try {
    const created = await api<NamedToken>("/api/account/access-tokens", {
      method: "POST",
      body: JSON.stringify({ name: name.value, profile: profile.value, mailboxIds: selected.value }),
    });
    revealed.value = created.secret ?? "";
    name.value = "";
    await load();
  } catch (exception) {
    error.value = (exception as Error).message;
  } finally {
    creating.value = false;
  }
}

async function revoke(token: NamedToken) {
  if (!confirm(`吊销「${token.name}」？吊销后立即失效。`)) return;
  error.value = "";
  try {
    await api(`/api/account/access-tokens/${encodeURIComponent(token.id)}/revoke`, { method: "POST", body: "{}" });
    await load();
  } catch (exception) {
    error.value = (exception as Error).message;
  }
}

async function toggleDirectSend(event: Event) {
  const input = event.target as HTMLInputElement;
  const next = input.checked;
  if (savingDirectSend.value) {
    input.checked = mcpDirectSend.value;
    return;
  }
  if (
    next &&
    !confirm(
      "开启后，你的个人访问令牌和所有命名令牌均可通过 MCP 两步流程（prepare_draft → send）直接发出你拥有确认权限的邮件，无需再到页面确认。原有 dry-run、白名单、小时配额和出站规则仍然生效。确定开启吗？",
    )
  ) {
    input.checked = mcpDirectSend.value;
    return;
  }
  savingDirectSend.value = true;
  error.value = "";
  directSendNotice.value = "";
  try {
    const updated = await api<{ ok: true; mcpDirectSend: boolean }>("/api/account/mcp-direct-send", {
      method: "POST",
      body: JSON.stringify({ enabled: next }),
    });
    mcpDirectSend.value = updated.mcpDirectSend;
    directSendNotice.value = updated.mcpDirectSend
      ? "已开启：你的个人访问令牌与所有命名令牌现已获得 MCP send 权限。"
      : "已关闭：你的所有 MCP 访问令牌已收回 send 权限，发信需回到页面确认。";
  } catch (exception) {
    input.checked = mcpDirectSend.value;
    error.value = (exception as Error).message;
  } finally {
    savingDirectSend.value = false;
  }
}

async function copySecret() {
  if (!revealed.value) return;
  await navigator.clipboard.writeText(revealed.value).catch(() => undefined);
}

onMounted(() => {
  load().catch((exception: Error) => {
    error.value = exception.message;
  });
});
</script>
<template>
  <div class="page-head"><div><h1>访问令牌</h1><p>每把令牌绑定指定邮箱，并使用命名 profile：只读、可草稿或可整理。默认均无 send 权限；开启下方 MCP 直接发信后，你的所有令牌可通过两步流程发信。明文只在创建时出现一次。</p></div></div>
  <nav class="settings-nav">
    <router-link to="/settings/mailboxes">邮箱连接</router-link>
    <router-link to="/settings/tokens">访问令牌</router-link>
    <router-link to="/settings/webhooks">Webhook</router-link>
    <router-link to="/settings/devices">移动设备</router-link>
    <router-link v-if="isAdmin" to="/settings/send">发送策略</router-link>
    <router-link v-if="isAdmin" to="/settings/members">成员</router-link>
  </nav>
  <p class="page-note">接入配置里的个人令牌仍然可用，默认拥有可整理权限并绑定你自己的全部邮箱。这里新建的令牌不会再显示明文。</p>
  <p v-if="error" class="error">{{ error }}</p>
  <section class="policy-block mcp-send-card">
    <div class="mcp-send-head">
      <h2>MCP 直接发信</h2>
      <span class="badge" :class="mcpDirectSend ? 'tone-amber' : 'tone-slate'">{{ mcpDirectSend ? "已开启" : "默认关闭" }}</span>
    </div>
    <label class="confirm">
      <input
        type="checkbox"
        :checked="mcpDirectSend"
        :disabled="savingDirectSend || !directSendLoaded"
        @change="toggleDirectSend"
      />
      <span>允许我的所有 MCP 访问令牌直接发信（个人访问令牌与全部命名令牌）</span>
    </label>
    <p class="page-note">仅对当前账号生效，关闭时 MCP 只能起草。开启后仍沿用两步流程（先 prepare_draft 生成草稿，再调用 send 并传 confirmed: true），仅可发送你拥有确认权限且在令牌绑定范围内的邮箱，原有的 dry-run、收件人白名单、小时配额及出站规则校验全部保留生效。</p>
    <p v-if="directSendNotice" class="signature-notice" role="status">{{ directSendNotice }}</p>
  </section>
  <section v-if="revealed" class="token-once">
    <b>请立即复制。离开或刷新后无法再查看。</b>
    <code>{{ revealed }}</code>
    <button class="secondary" type="button" @click="copySecret">复制</button>
  </section>
  <form class="policy-block" @submit.prevent="createToken">
    <h2>新建令牌</h2>
    <label class="stack-field">名称<input v-model="name" required maxlength="64" placeholder="例如 只读助手" /></label>
    <label class="stack-field">profile
      <select v-model="profile">
        <option value="readonly">只读</option>
        <option value="draft">可草稿</option>
        <option value="organize">可整理</option>
      </select>
    </label>
    <fieldset class="stack-field">
      <legend>绑定邮箱</legend>
      <label v-for="box in mailboxes" :key="box.id" class="confirm">
        <input v-model="selected" type="checkbox" :value="box.id" />{{ box.address }}<span v-if="box.shared" class="badge tone-slate">共享</span>
      </label>
      <p v-if="!mailboxes.length" class="page-note">先连接一只邮箱，才能绑定令牌。</p>
    </fieldset>
    <button class="primary" type="submit" :disabled="creating || !selected.length">{{ creating ? "正在创建…" : "创建" }}</button>
  </form>
  <div class="data-table-wrap">
    <table class="data-table">
      <thead><tr><th>名称</th><th>profile</th><th>绑定邮箱</th><th>创建时间</th><th></th></tr></thead>
      <tbody>
        <tr v-for="token in tokens" :key="token.id">
          <td>{{ token.name }}</td>
          <td><span class="badge" :class="PROFILE_TONES[token.profile] ?? 'tone-teal'">{{ PROFILE_LABELS[token.profile] ?? token.profile }}</span></td>
          <td>{{ token.mailboxIds.map(mailboxLabel).join("、") }}</td>
          <td class="nowrap tabular">{{ formatTime(token.createdAt) }}</td>
          <td><button class="danger" type="button" @click="revoke(token)">吊销</button></td>
        </tr>
        <tr v-if="!tokens.length"><td colspan="5">还没有命名令牌。</td></tr>
      </tbody>
    </table>
  </div>
</template>
