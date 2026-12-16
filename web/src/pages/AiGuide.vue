<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useRouter } from "vue-router";
import { api, currentMcpUrl, type AccessConfig } from "../api";
import AppIcon from "../components/AppIcon.vue";

const router = useRouter();
const mode = ref<"json" | "form">("json");
const copied = ref(false);
const copiedKey = ref<"" | "json" | "params" | "url" | "auth">("");
const burstTick = ref(0);
const toast = ref("");
const access = ref<AccessConfig | null>(null);
const error = ref("");
let copyTimer: number | undefined;
let copySnippetTimer: number | undefined;
let toastTimer: number | undefined;

const mcpUrl = computed(() => currentMcpUrl() || access.value?.mcpUrl || "");
const accessToken = computed(() => access.value?.accessToken || "");
const mcpDirectSend = computed(() => Boolean(access.value?.mcpDirectSend));

function buildPrompt(url: string, token: string, directSend: boolean) {
  if (directSend) {
    return `你现在可以通过 Nx Inbox 用我的邮箱。Nx Inbox 是一个邮箱 MCP 服务。

请用 Streamable HTTP 连上它，接口在：
${url}

请求头带上：
Authorization: Bearer ${token}

连上之后，你可以帮我：列信、搜索、读信、写草稿、发信。

重要：当前账号已开启 MCP 直接发信。发信请沿用两步流程：先调用 prepare_draft 生成草稿拿到 draftId，再调用 send 并传入 confirmed: true 提交。原有的 dry-run、收件人白名单、小时配额和出站规则仍然生效。`;
  }
  return `你现在可以通过 Nx Inbox 用我的邮箱。Nx Inbox 是一个邮箱 MCP 服务。

请用 Streamable HTTP 连上它，接口在：
${url}

请求头带上：
Authorization: Bearer ${token}

连上之后，你可以帮我：列信、搜索、读信、写草稿。

重要：真发出去之前，必须等我在确认页勾选同意。默认不会真发，你也不要自动发出。要发的时候先写好草稿，再让我去确认。`;
}

const promptText = computed(() =>
  accessToken.value && mcpUrl.value ? buildPrompt(mcpUrl.value, accessToken.value, mcpDirectSend.value) : "",
);

const authHeaderValue = computed(() => (accessToken.value ? `Bearer ${accessToken.value}` : ""));

const mcpJsonConfig = computed(() => `{
  "mcpServers": {
    "Nx Inbox": {
      "url": ${JSON.stringify(mcpUrl.value)},
      "headers": {
        "Authorization": ${JSON.stringify(authHeaderValue.value)}
      }
    }
  }
}`);

const paramsText = computed(() =>
  accessToken.value && mcpUrl.value
    ? [
        "服务名称：Nx Inbox",
        "传输方式：Streamable HTTP",
        `服务地址：${mcpUrl.value}`,
        `请求头：Authorization: ${authHeaderValue.value}`,
      ].join("\n")
    : "",
);

function fallbackCopy(text: string) {
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.position = "fixed";
  area.style.left = "-9999px";
  document.body.appendChild(area);
  area.select();
  document.execCommand("copy");
  area.remove();
}
async function writeClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    fallbackCopy(text);
  }
}
function showToast(message: string) {
  toast.value = message;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.value = ""), 2300);
}
async function copyPrompt() {
  if (!promptText.value) return;
  await writeClipboard(promptText.value);
  copied.value = true;
  burstTick.value += 1;
  showToast("已复制提示词，直接贴到 AI 对话里就行");
  window.clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => (copied.value = false), 1600);
}
async function copySnippet(key: "json" | "params" | "url" | "auth", text: string, label: string) {
  if (!text) return;
  await writeClipboard(text);
  copiedKey.value = key;
  showToast(`已复制${label}`);
  window.clearTimeout(copySnippetTimer);
  copySnippetTimer = window.setTimeout(() => (copiedKey.value = ""), 1600);
}
async function load() {
  try {
    access.value = await api<AccessConfig>("/api/account/access-config");
  } catch (e) {
    error.value = (e as Error).message;
  }
}
onMounted(load);
onUnmounted(() => {
  window.clearTimeout(copyTimer);
  window.clearTimeout(copySnippetTimer);
  window.clearTimeout(toastTimer);
});
</script>

<template>
  <div class="page-head guide-head">
    <div><h1>在 AI 里用上你的邮箱</h1></div>
    <button class="secondary" @click="router.back()"><AppIcon name="back" :size="16" />返回</button>
  </div>
  <p class="guide-lead">支持任意兼容远程 MCP（Streamable HTTP）的 AI 客户端、编辑器、命令行工具和 Agent。把下面这段提示词直接贴进对话就能用，或按下方通用配置手动接入；内容已填入你当前登录账号的地址和访问令牌，不要转发给别人。</p>
  <p v-if="error" class="error">{{ error }}</p>

  <section class="mcp-flow-viz" aria-label="MCP 安全接入数据流">
    <div class="flow-node">
      <span class="flow-node-icon tone-violet"><AppIcon name="sparkles" :size="17" /></span>
      <div>
        <b>任意 AI 工具</b>
        <small>MCP 客户端 · Agent</small>
      </div>
    </div>
    <div class="flow-pipe" aria-hidden="true">
      <svg viewBox="0 0 120 24" preserveAspectRatio="none">
        <defs>
          <linearGradient id="nxBeamA" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#8b5cf6" stop-opacity="0" />
            <stop offset="50%" stop-color="#2dd4bf" stop-opacity="1" />
            <stop offset="100%" stop-color="#38bdf8" stop-opacity="0" />
          </linearGradient>
        </defs>
        <path class="flow-track" d="M 4 12 L 116 12" />
        <path class="flow-beam" stroke="url(#nxBeamA)" d="M 4 12 L 116 12" />
        <circle class="flow-spark" r="3" cy="12" cx="4" />
      </svg>
      <span class="flow-tag">Streamable HTTP</span>
    </div>
    <div class="flow-node flow-node-hub">
      <span class="flow-node-icon tone-teal"><AppIcon name="server" :size="17" /></span>
      <div>
        <b>Nx Inbox 中枢</b>
        <small>Bearer 隔离 · 审计追踪</small>
      </div>
    </div>
    <div class="flow-pipe" aria-hidden="true">
      <svg viewBox="0 0 120 24" preserveAspectRatio="none">
        <defs>
          <linearGradient id="nxBeamB" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#2dd4bf" stop-opacity="0" />
            <stop offset="50%" stop-color="#10b981" stop-opacity="1" />
            <stop offset="100%" stop-color="#f59e0b" stop-opacity="0" />
          </linearGradient>
        </defs>
        <path class="flow-track" d="M 4 12 L 116 12" />
        <path class="flow-beam flow-beam-delay" stroke="url(#nxBeamB)" d="M 4 12 L 116 12" />
        <circle class="flow-spark flow-spark-delay" r="3" cy="12" cx="4" />
      </svg>
      <span class="flow-tag">{{ mcpDirectSend ? "允许 MCP 直接发信" : "发信人工确认" }}</span>
    </div>
    <div class="flow-node">
      <span class="flow-node-icon tone-emerald"><AppIcon name="shield" :size="17" /></span>
      <div>
        <b>你的邮箱</b>
        <small>列信 · 搜索 · 草稿闸门</small>
      </div>
    </div>
  </section>

  <section class="prompt-hero prompt-hero-dark">
    <div class="prompt-head">
      <h2><span class="hero-icon tone-violet"><AppIcon name="sparkles" :size="17" /></span>贴给 AI 的提示词<span class="hero-pill">推荐一键接入</span></h2>
      <div class="copy-btn-wrap">
        <button class="primary" :class="{ 'is-copied': copied }" :disabled="!promptText" @click="copyPrompt">
          <AppIcon :name="copied ? 'check' : 'copy'" :size="16" />
          {{ copied ? "已复制" : "复制提示词" }}
        </button>
        <span v-if="burstTick" :key="burstTick" class="copy-burst" aria-hidden="true">
          <i></i><i></i><i></i><i></i><i></i><i></i>
        </span>
      </div>
    </div>
    <div v-if="mcpUrl" class="prompt-meta-bar">
      <span class="meta-chip meta-url"><AppIcon name="server" :size="13" />接口：<code>{{ mcpUrl }}</code></span>
      <span class="meta-chip meta-token"><AppIcon name="key" :size="13" />鉴权：<code>Bearer {{ accessToken ? `${accessToken.slice(0, 10)}…` : "未生成" }}</code></span>
    </div>
    <pre class="prompt-body prompt-body-dark">{{ promptText || "正在载入你的接入信息…" }}</pre>
  </section>

  <div class="guide-tool-bar">
    <div class="segmented" :class="{ 'is-second': mode === 'form' }">
      <span class="segmented-thumb" aria-hidden="true"></span>
      <button type="button" :class="{ active: mode === 'json' }" @click="mode = 'json'">JSON 配置</button>
      <button type="button" :class="{ active: mode === 'form' }" @click="mode = 'form'">表单 / 连接参数</button>
    </div>
    <p>适用于所有支持远程 MCP（Streamable HTTP）的 AI 工具，按所用客户端的填写方式任选其一。</p>
  </div>
  <div :key="mode" class="guide-split guide-panel-enter">
    <section class="guide-panel">
      <h2>{{ mode === "json" ? "通过配置文件接入（JSON）" : "通过表单或接口参数接入" }}</h2>
      <ol class="guide-steps" v-if="mode === 'json'">
        <li style="--stagger: 0"><b>1</b><span>先在这里把邮箱连上；如需查看或轮换凭据，可前往<router-link to="/settings/mailboxes">设置 → 接入配置</router-link>或<router-link to="/settings/tokens">访问令牌</router-link>。</span></li>
        <li style="--stagger: 1"><b>2</b><span>打开你使用的 AI 客户端、代码编辑器或命令行工具的 MCP 设置，找到远程 MCP 配置文件（常见为 <code>mcp.json</code> 或同类 JSON 配置）。</span></li>
        <li style="--stagger: 2"><b>3</b><span>将右侧的 <code>mcpServers</code> 片段合并进配置文件；如果所用工具采用独立字段格式，按同样的 <code>url</code> 与 <code>headers.Authorization</code> 填入即可。</span></li>
        <li style="--stagger: 3"><b>4</b><span>确认传输方式为远程 <code>Streamable HTTP</code>，保存配置并刷新 MCP 服务列表。</span></li>
        <li style="--stagger: 4"><b>5</b><span>{{ mcpDirectSend ? "连接成功后即可列信、搜索、读信、写草稿，并按两步流程调用 send 直接发信；如需收回权限，可随时前往" : "连接成功后即可列信、搜索、读信、写草稿。默认真发仍需回到本站确认页勾选；如需允许 MCP 直接发信，可前往" }}<router-link to="/settings/tokens">设置 → 访问令牌</router-link>{{ mcpDirectSend ? "关闭。" : "按需开启。" }}</span></li>
      </ol>
      <ol class="guide-steps" v-else>
        <li style="--stagger: 0"><b>1</b><span>先在这里把邮箱连上；如需按邮箱缩小授权范围，可到<router-link to="/settings/tokens">设置 → 访问令牌</router-link>创建命名令牌替换使用。</span></li>
        <li style="--stagger: 1"><b>2</b><span>在支持图形化配置的 AI 客户端、自定义连接器、工作流平台或自建 Agent 中，选择新增远程 MCP 服务（URL 方式）。</span></li>
        <li style="--stagger: 2"><b>3</b><span>按右侧参数依次填入服务名称、传输方式 <code>Streamable HTTP</code> 与服务地址 <code>{{ mcpUrl || "本站 /mcp 地址" }}</code>。</span></li>
        <li style="--stagger: 3"><b>4</b><span>在自定义请求头（Headers）中添加 <code>Authorization</code>，值填 <code>Bearer</code> 加上你的访问令牌。</span></li>
        <li style="--stagger: 4"><b>5</b><span>{{ mcpDirectSend ? "保存启用后即可在对话或自动化流程中调用，并允许按两步流程直接发信；可在" : "保存启用后即可在对话或自动化流程中调用。默认发出邮件仍需你在本站确认页勾选；如需放开，可在" }}<router-link to="/settings/tokens">设置 → 访问令牌</router-link>{{ mcpDirectSend ? "随时关闭。" : "开启 MCP 直接发信。" }}</span></li>
      </ol>
    </section>
    <section class="guide-panel placeholder-config">
      <div class="panel-head-row">
        <h2><span class="panel-icon tone-indigo"><AppIcon name="lock" :size="15" /></span>{{ mode === "json" ? "MCP JSON 配置" : "通用连接参数" }}</h2>
        <button
          v-if="mode === 'json'"
          type="button"
          class="secondary copy-mini"
          :class="{ 'is-copied': copiedKey === 'json' }"
          :disabled="!accessToken || !mcpUrl"
          @click="copySnippet('json', mcpJsonConfig, ' MCP JSON 配置')"
        >
          <AppIcon :name="copiedKey === 'json' ? 'check' : 'copy'" :size="14" />{{ copiedKey === "json" ? "已复制" : "复制 JSON" }}
        </button>
        <button
          v-else
          type="button"
          class="secondary copy-mini"
          :class="{ 'is-copied': copiedKey === 'params' }"
          :disabled="!paramsText"
          @click="copySnippet('params', paramsText, '全部连接参数')"
        >
          <AppIcon :name="copiedKey === 'params' ? 'check' : 'copy'" :size="14" />{{ copiedKey === "params" ? "已复制" : "复制全部" }}
        </button>
      </div>
      <p>已填入你当前登录账号在本站的地址和令牌，按所用工具要求粘贴即可，保存时注意不要把令牌发给别人。</p>
      <pre v-if="mode === 'json'" class="mcp-code">{{ mcpJsonConfig }}</pre>
      <div v-else class="placeholder-fields">
        <label>服务名称<span>Nx Inbox</span></label>
        <label>传输方式<span>Streamable HTTP</span></label>
        <label>
          服务地址
          <span>{{ mcpUrl || "正在载入…" }}</span>
          <button
            type="button"
            class="secondary copy-mini"
            :class="{ 'is-copied': copiedKey === 'url' }"
            :disabled="!mcpUrl"
            @click="copySnippet('url', mcpUrl, '服务地址')"
          >
            <AppIcon :name="copiedKey === 'url' ? 'check' : 'copy'" :size="13" />{{ copiedKey === "url" ? "已复制" : "复制" }}
          </button>
        </label>
        <label>请求头键<span>Authorization</span></label>
        <label>
          请求头值
          <span>{{ authHeaderValue || "正在载入…" }}</span>
          <button
            type="button"
            class="secondary copy-mini"
            :class="{ 'is-copied': copiedKey === 'auth' }"
            :disabled="!authHeaderValue"
            @click="copySnippet('auth', authHeaderValue, '请求头值')"
          >
            <AppIcon :name="copiedKey === 'auth' ? 'check' : 'copy'" :size="13" />{{ copiedKey === "auth" ? "已复制" : "复制" }}
          </button>
        </label>
      </div>
    </section>
  </div>
  <Transition name="toast"><p v-if="toast" class="toast success" role="status"><AppIcon name="check" :size="15" />{{ toast }}</p></Transition>
</template>
