<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { publicUrl } from "../api";
import AppIcon from "../components/AppIcon.vue";

type Callout = {
  id: number;
  title: string;
  desc: string;
  x: number;
  y: number;
  w: number;
  h: number;
  tone?: "teal" | "warn";
  pin?: "tl" | "tr";
};

type Figure = {
  key: string;
  tabLabel?: string;
  image: string;
  alt: string;
  caption: string;
  callouts: Callout[];
};

type Chapter = {
  id: string;
  num: string;
  shortTitle: string;
  title: string;
  summary: string;
  tips: string[];
  actions: Array<{ label: string; to: string; primary?: boolean }>;
  figures: Figure[];
};

const chapters: Chapter[] = [
  {
    id: "connect",
    num: "01",
    shortTitle: "连接邮箱",
    title: "连接邮箱",
    summary:
      "支持通用 IMAP/SMTP 邮箱与 OAuth 企业/个人邮箱。所有密码与刷新令牌在服务端均以 AES-256-GCM 加密存放，不写进明文配置或审计。",
    tips: [
      "国内常见邮箱（如 QQ、163）请使用服务商后台生成的授权码，不要填网页登录密码；IMAP 端口通常为 993，用户名填完整邮箱地址。",
      "如需从本系统真实发信，可展开或填写可选 SMTP 主机，端口留空默认 465，发送时自动复用当前连接的授权码。",
      "Microsoft 365、个人 Outlook.com 与 Gmail 需管理员先在 .env 中配置对应的客户端凭据，未配置时页面会直接提示缺项。",
    ],
    actions: [
      { label: "打开连接向导", to: "/onboarding/connect", primary: true },
      { label: "管理已连邮箱", to: "/settings/mailboxes" },
    ],
    figures: [
      {
        key: "connect",
        image: "/guide/01-connect.png",
        alt: "连接邮箱向导界面，展示 OAuth 入口与 IMAP/SMTP 表单",
        caption: "连接邮箱页：上方为 OAuth 快捷入口，下方为通用 IMAP/SMTP 配置。",
        callouts: [
          {
            id: 1,
            title: "选择邮箱类型（OAuth / IMAP）",
            desc: "支持 Microsoft 365（组织租户）、个人 Outlook.com（consumers 租户）、Gmail API 以及通用 IMAP，OAuth 授权后刷新令牌加密入库。",
            x: 22.5,
            y: 21.84,
            w: 56.25,
            h: 19.49,
          },
          {
            id: 2,
            title: "通用 IMAP 与可选 SMTP 表单",
            desc: "填写主机、端口 993、完整邮箱与授权码即可收信；补填 SMTP 主机（端口可留空默认 465）即可在人审确认后发信。",
            x: 22.5,
            y: 51.89,
            w: 56.25,
            h: 42.97,
          },
        ],
      },
    ],
  },
  {
    id: "inbox",
    num: "02",
    shortTitle: "收件与整理",
    title: "收件箱、多连接与日常整理",
    summary:
      "登录后的主工作区统一管理多只邮箱连接。顶栏切账号，侧栏切文件夹，点进邮件可查看消毒后的 HTML、下载 10 MB 内附件、浏览同一会话、转发与整理。",
    tips: [
      "支持标已读、星标/取消星标、归档、移入垃圾箱与移到任意文件夹，刻意不提供永久删除操作，防止误删。",
      "搜索页默认按主题与发件人匹配，勾选「含正文」后可逐封匹配纯文本正文；本系统不做跨月语义检索。",
      "如果账号下某一只邮箱临时断连或密码失效，其余健康邮箱仍可正常收发，不会被单点阻塞。",
    ],
    actions: [
      { label: "打开收件箱", to: "/mail", primary: true },
      { label: "前往邮件搜索", to: "/mail/search" },
    ],
    figures: [
      {
        key: "inbox",
        image: "/guide/02-inbox.png",
        alt: "收件箱主界面，展示顶栏切换、侧栏导航、筛选栏与邮件列表",
        caption: "收件箱主界面：顶栏切邮箱连接，左侧切模块与文件夹，右侧按时间窗查看邮件。",
        callouts: [
          {
            id: 1,
            title: "顶栏连接切换器",
            desc: "查看当前选中邮箱的连接状态，点开菜单可在多只已连邮箱之间切换，或快速新增与管理连接。",
            x: 59.9,
            y: 1.25,
            w: 25,
            h: 4.74,
            pin: "tr",
          },
          {
            id: 2,
            title: "侧栏导航与文件夹",
            desc: "顶部切换收件箱、搜索、待确认、待我审批与草稿闸门；中部进入管理与帮助；底部显示当前连接的真实文件夹。",
            x: 0.4,
            y: 7.37,
            w: 17.7,
            h: 88.42,
            pin: "tr",
          },
          {
            id: 3,
            title: "时间窗与未读筛选",
            desc: "按近 7 天、近 30 天或全部范围拉取，一键过滤未读邮件或手动刷新。",
            x: 76,
            y: 23.68,
            w: 21.5,
            h: 4.74,
            pin: "tr",
          },
          {
            id: 4,
            title: "邮件列表区",
            desc: "点击任意邮件进入读信页，可安全渲染 HTML、查看附件及 ClamAV 扫描结果、按会话串浏览并一键转发或整理。",
            x: 20.63,
            y: 34.04,
            w: 76.88,
            h: 50.26,
          },
        ],
      },
    ],
  },
  {
    id: "draft-gate",
    num: "03",
    shortTitle: "发信闸门",
    title: "发信闸门与人工确认",
    summary:
      "无论是在网页起草还是由 AI 通过 MCP 调用 prepare_draft，邮件都只会先存为 30 分钟有效的加密草稿快照，必须进入确认页人工勾选后才能提交。",
    tips: [
      "确认页只展示服务端已锁定的草稿快照（含收件人、正文和附件名），不允许原地修改，确保「所见即所发」。",
      "提交前自动经过本地出站规则（拦截空正文、{name} 占位符、10 分钟重复发送、正文提附件却未传附件）、收件人白名单与小时配额校验。",
      "同一份草稿只会真实提交一次；重复点击确认会幂等返回首次发送结果，不会重复发给客户。",
    ],
    actions: [
      { label: "写一份新草稿", to: "/mail/compose", primary: true },
      { label: "查看待确认队列", to: "/mail/drafts" },
    ],
    figures: [
      {
        key: "draft-gate",
        image: "/guide/03-draft-gate.png",
        alt: "发送确认页界面，展示警示条、草稿快照、配额、确认勾选框和提交按钮",
        caption: "发信确认页：核对服务端不可变快照、剩余配额与干跑状态后，勾选确认才会投递。",
        callouts: [
          {
            id: 1,
            title: "发信红线警示条",
            desc: "明确提示发出前必须核对收件人与正文，未勾选前不会自动外发。",
            x: 20.63,
            y: 13.86,
            w: 68.75,
            h: 6.64,
            tone: "warn",
            pin: "tr",
          },
          {
            id: 2,
            title: "不可变草稿快照与配额",
            desc: "只读展示 dry-run 状态、本小时剩余配额、草稿编号、收件人、主题、正文与附件清单（含过期时间）。",
            x: 20.63,
            y: 21.86,
            w: 68.75,
            h: 54.41,
            pin: "tr",
          },
          {
            id: 3,
            title: "人工核对勾选框",
            desc: "发送动作强依赖本人或授权审批人的网页登录会话勾选确认，任何 AI 访问令牌均无法代签。",
            x: 20.63,
            y: 77.3,
            w: 68.75,
            h: 4.09,
            tone: "warn",
            pin: "tr",
          },
          {
            id: 4,
            title: "废弃与确认发送按钮",
            desc: "确认无误点击「确认发送」；如发现收件人或内容不对，可点击「废弃」终止草稿（跨人审批拒绝需选原因码）。",
            x: 20.63,
            y: 90.43,
            w: 76.88,
            h: 3.41,
            pin: "tr",
          },
        ],
      },
    ],
  },
  {
    id: "send-policy",
    num: "04",
    shortTitle: "发送策略",
    title: "发送策略与收件人白名单",
    summary:
      "管理员可在发送策略页统一管控干跑模式、小时发信上限与收件人白名单，并支持为单只邮箱连接设置独立覆盖规则。",
    tips: [
      "发送策略接口仅允许管理员通过网页登录会话读写，任何 Bearer 令牌都无法查看或篡改全局开关。",
      "开启收件人白名单后，To、Cc、Bcc 中只要有一个地址不在允许名单内就会被直接拦截，不消耗配额。",
      "单只邮箱连接设置了小时上限覆盖后，所有通过该连接起草并确认的成员共享同一条连接额度，防止多成员并发超发。",
    ],
    actions: [{ label: "打开发送策略", to: "/settings/send", primary: true }],
    figures: [
      {
        key: "send-policy",
        image: "/guide/04-send-policy.png",
        alt: "发送策略页，展示 dry-run 开关、本小时配额和收件人允许名单",
        caption: "发送策略页：从上到下依次为干跑开关、小时配额和收件人允许名单。",
        callouts: [
          {
            id: 1,
            title: "全局 dry-run 干跑开关",
            desc: "开启后所有确认发送只跑规则和审计、不真正发出；验收试跑阶段建议开启，正式投产再关闭。",
            x: 20.63,
            y: 16.54,
            w: 67.19,
            h: 10.31,
            tone: "warn",
          },
          {
            id: 2,
            title: "小时配额与连接级覆盖",
            desc: "展示全局每小时已用与上限，并允许为指定邮箱连接单独设定更严格的每小时上限。",
            x: 20.63,
            y: 28.09,
            w: 67.19,
            h: 19.01,
          },
          {
            id: 3,
            title: "实例与单连接收件人白名单",
            desc: "可启用全站或单邮箱允许名单，多个邮箱用换行或逗号分隔，拦截记录只写原因码不写正文。",
            x: 20.63,
            y: 48.35,
            w: 67.19,
            h: 40.18,
          },
        ],
      },
    ],
  },
  {
    id: "governance",
    num: "05",
    shortTitle: "令牌与审批",
    title: "访问令牌与成员审批矩阵",
    summary:
      "面向多 Agent 与多人协作场景，可按最小权限签发绑定指定邮箱的命名令牌，并在成员矩阵中配置「成员 / 审批人 / 管理员」角色与跨人审批权限。",
    tips: [
      "命名令牌仅提供「只读」「可草稿」「可整理」三个档位，永远不包含 send 权限，且严格隔离未绑定的其他邮箱及其草稿、审计与收件租约。",
      "新签发的命名令牌明文只在创建瞬间展示一次，请立即复制保存；泄露后可随时一键吊销。",
      "在成员矩阵中将某位成员的邮箱权限设为「确认」，即可支持「同事或 AI 起草 → 审批人在『待我审批』核对放行或带原因码驳回」的协作闭环。",
    ],
    actions: [
      { label: "管理访问令牌", to: "/settings/tokens", primary: true },
      { label: "管理成员矩阵", to: "/settings/members" },
      { label: "打开待我审批", to: "/mail/approvals" },
    ],
    figures: [
      {
        key: "tokens",
        tabLabel: "访问令牌（按邮箱隔离）",
        image: "/guide/05-tokens.png",
        alt: "访问令牌管理页，展示三档位选择、绑定邮箱与已签发令牌表格",
        caption: "访问令牌页：按用途创建只读、可草稿或可整理令牌，并绑定到具体邮箱连接。",
        callouts: [
          {
            id: 1,
            title: "三档位命名令牌（永不含发信）",
            desc: "为不同 AI 助手创建独立命名令牌，分别授予只读、可草稿或可整理权限，杜绝越权。",
            x: 20.63,
            y: 30.25,
            w: 76.88,
            h: 42.87,
          },
          {
            id: 2,
            title: "绑定指定邮箱范围",
            desc: "勾选该令牌可见的邮箱（同时支持 IMAP 与 OAuth 连接），未勾选邮箱的邮件、草稿和审计均完全不可见。",
            x: 22.27,
            y: 53.35,
            w: 73.59,
            h: 12.01,
            tone: "warn",
          },
          {
            id: 3,
            title: "已签发令牌列表与即时吊销",
            desc: "查看各令牌的名称、档位、绑定邮箱和创建时间，点击「吊销」后该令牌立即失效。",
            x: 20.63,
            y: 74.82,
            w: 76.88,
            h: 17.58,
          },
        ],
      },
      {
        key: "members",
        tabLabel: "成员角色与邮箱矩阵",
        image: "/guide/06-members.png",
        alt: "成员与邮箱权限矩阵页，展示成员角色表和按邮箱授权矩阵",
        caption: "成员与邮箱页：上方调整成员角色，下方按邮箱配置无、读、草稿、整理、确认五档权限。",
        callouts: [
          {
            id: 1,
            title: "成员角色管理",
            desc: "新实例首个注册账号自动成为管理员；管理员可把其他已注册成员调整为「成员」「审批人」或「管理员」。",
            x: 20.63,
            y: 25.12,
            w: 76.88,
            h: 30.95,
            pin: "tr",
          },
          {
            id: 2,
            title: "邮箱细粒度权限矩阵",
            desc: "逐一设定成员对每只邮箱的权限上限（最高到「确认」，无代发），实现跨人起草与集中审批。",
            x: 20.63,
            y: 57.79,
            w: 76.88,
            h: 32.82,
            tone: "warn",
            pin: "tr",
          },
        ],
      },
    ],
  },
  {
    id: "ai-audit",
    num: "06",
    shortTitle: "AI 与审计",
    title: "接入 AI 工具与只读审计",
    summary:
      "在「在 AI 里使用」页面直接获取当前站点的远程 MCP 地址与个人访问令牌，可一键复制并接入任意支持 Streamable HTTP MCP 的 AI 客户端、编辑器、CLI 或 Agent 平台；所有读写、起草、确认与拒绝行为都会沉淀到独立审计库。",
    tips: [
      "复制给 AI 的提示词里包含你当前登录账号的个人令牌，请只贴到自己的 AI 客户端，不要转发给他人；需要缩小范围时请改用上一节的命名令牌。",
      "「审计」页（/admin）为只读元数据列表：仅记录时间、动作、工具、操作者、邮箱 ID、草稿 ID 与原因码，绝不记录邮件正文、主题、令牌或密码。",
      "普通用户只能查看自己的审计记录；每次发信拒绝都会记下具体原因码，便于快速排查白名单、配额或占位符问题。",
    ],
    actions: [
      { label: "打开 AI 接入引导", to: "/help/ai", primary: true },
      { label: "查看只读审计", to: "/admin" },
    ],
    figures: [
      {
        key: "ai-guide",
        image: "/guide/07-ai-guide.png",
        alt: "在 AI 里使用引导页，展示可复制提示词、通用接入方式切换与配置模板",
        caption: "AI 接入页：自动带出当前站点的 Streamable HTTP 地址与令牌（图示中已做示例脱敏）。",
        callouts: [
          {
            id: 1,
            title: "一键复制 AI 提示词",
            desc: "包含当前站点 /mcp 地址、请求头与「发信必须等人工确认」约束，贴入对话即可使用。",
            x: 20.63,
            y: 25.54,
            w: 76.88,
            h: 32.51,
          },
          {
            id: 2,
            title: "切换通用接入方式",
            desc: "在「JSON 配置」与「表单 / 连接参数」两种通用远程 MCP 接入方式之间一键切换。",
            x: 20.63,
            y: 59.29,
            w: 76.88,
            h: 2.94,
            pin: "tr",
          },
          {
            id: 3,
            title: "通用步骤与配置模板",
            desc: "左侧为 5 步通用接入清单，右侧提供标准 MCP JSON 配置或可一键复制的连接参数字段。",
            x: 20.63,
            y: 63.01,
            w: 76.88,
            h: 31.29,
          },
        ],
      },
    ],
  },
];

const activeChapterId = ref(chapters[0].id);
const activeFigureByChapter = ref<Record<string, string>>({
  governance: "tokens",
});
const activeCalloutByFigure = ref<Record<string, number | null>>({});
const lightbox = ref<{ figure: Figure; chapterTitle: string } | null>(null);

function currentFigure(chapter: Chapter): Figure {
  const key = activeFigureByChapter.value[chapter.id];
  return chapter.figures.find((item) => item.key === key) ?? chapter.figures[0];
}

function selectFigure(chapterId: string, figureKey: string) {
  activeFigureByChapter.value = { ...activeFigureByChapter.value, [chapterId]: figureKey };
}

function setActiveCallout(figureKey: string, id: number | null) {
  activeCalloutByFigure.value = { ...activeCalloutByFigure.value, [figureKey]: id };
}

function toggleCallout(figureKey: string, id: number) {
  const current = activeCalloutByFigure.value[figureKey];
  setActiveCallout(figureKey, current === id ? null : id);
}

function jumpTo(id: string) {
  activeChapterId.value = id;
  const el = document.getElementById(`guide-${id}`);
  el?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function openLightbox(figure: Figure, chapterTitle: string) {
  lightbox.value = { figure, chapterTitle };
}

function closeLightbox() {
  lightbox.value = null;
}

const activeLightboxCallout = computed(() =>
  lightbox.value ? activeCalloutByFigure.value[lightbox.value.figure.key] ?? null : null,
);

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && lightbox.value) closeLightbox();
}

let observer: IntersectionObserver | null = null;

onMounted(() => {
  window.addEventListener("keydown", onKeydown);
  if (typeof IntersectionObserver !== "undefined") {
    const root = document.querySelector(".main-canvas");
    observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio);
        const top = visible[0]?.target.id.replace(/^guide-/, "");
        if (top) activeChapterId.value = top;
      },
      { root, rootMargin: "-15% 0px -65% 0px", threshold: [0.05, 0.25, 0.5] },
    );
    for (const chapter of chapters) {
      const el = document.getElementById(`guide-${chapter.id}`);
      if (el) observer.observe(el);
    }
  }
});
onUnmounted(() => {
  window.removeEventListener("keydown", onKeydown);
  observer?.disconnect();
});
</script>

<template>
  <div class="manual-page">
    <div class="page-head">
      <div>
        <h1>使用说明</h1>
        <p>结合真实页面截图与编号批注，5 分钟掌握连接邮箱、收信整理、发信闸门、团队权限与 AI 接入。</p>
      </div>
      <div class="actions">
        <router-link class="secondary button-link" to="/onboarding/connect">
          <AppIcon name="plus" :size="16" />连接邮箱
        </router-link>
        <router-link class="primary button-link" to="/help/ai">
          <AppIcon name="sparkles" :size="16" />在 AI 里使用
        </router-link>
      </div>
    </div>

    <section class="manual-flow" aria-label="核心工作流程">
      <div class="manual-flow-step">
        <span class="manual-step-num">1</span>
        <div>
          <b>连接邮箱</b>
          <p>支持 IMAP/SMTP 与 OAuth，凭据加密存储。</p>
        </div>
      </div>
      <div class="manual-flow-step">
        <span class="manual-step-num">2</span>
        <div>
          <b>网页或 AI 读写起草</b>
          <p>列信、搜索、读信、整理与写草稿；令牌无发信权。</p>
        </div>
      </div>
      <div class="manual-flow-step">
        <span class="manual-step-num">3</span>
        <div>
          <b>闸门校验与人工确认</b>
          <p>规则、白名单与配额拦截后，本人勾选确认才提交。</p>
        </div>
      </div>
      <div class="manual-flow-step">
        <span class="manual-step-num">4</span>
        <div>
          <b>真实投递与脱敏审计</b>
          <p>单次提交防重发，审计只记动作元数据不存正文。</p>
        </div>
      </div>
    </section>

    <nav class="manual-toc" aria-label="章节目录">
      <button
        v-for="chapter in chapters"
        :key="chapter.id"
        type="button"
        :class="{ active: activeChapterId === chapter.id }"
        @click="jumpTo(chapter.id)"
      >
        <span>{{ chapter.num }}</span>{{ chapter.shortTitle }}
      </button>
    </nav>

    <div class="manual-chapters">
      <article
        v-for="chapter in chapters"
        :id="`guide-${chapter.id}`"
        :key="chapter.id"
        class="manual-card"
      >
        <header class="manual-card-head">
          <div>
            <span class="manual-kicker">步骤 {{ chapter.num }}</span>
            <h2>{{ chapter.title }}</h2>
            <p>{{ chapter.summary }}</p>
          </div>
          <div class="manual-card-actions">
            <router-link
              v-for="act in chapter.actions"
              :key="act.to"
              :to="act.to"
              :class="[act.primary ? 'primary' : 'secondary', 'button-link']"
            >
              {{ act.label }}
            </router-link>
          </div>
        </header>

        <div v-if="chapter.figures.length > 1" class="manual-figure-tabs" role="tablist">
          <button
            v-for="fig in chapter.figures"
            :key="fig.key"
            type="button"
            role="tab"
            :aria-selected="currentFigure(chapter).key === fig.key"
            :class="{ active: currentFigure(chapter).key === fig.key }"
            @click="selectFigure(chapter.id, fig.key)"
          >
            {{ fig.tabLabel }}
          </button>
        </div>

        <div class="manual-split">
          <div class="manual-stage-col">
            <figure class="manual-figure">
              <div
                class="manual-shot-frame"
                role="button"
                tabindex="0"
                :aria-label="`放大查看：${currentFigure(chapter).caption}`"
                @click="openLightbox(currentFigure(chapter), chapter.title)"
                @keydown.enter="openLightbox(currentFigure(chapter), chapter.title)"
              >
                <img
                  :src="publicUrl(currentFigure(chapter).image)"
                  :alt="currentFigure(chapter).alt"
                  loading="lazy"
                />
                <div class="manual-overlay" aria-hidden="true">
                  <button
                    v-for="box in currentFigure(chapter).callouts"
                    :key="box.id"
                    type="button"
                    class="manual-box"
                    :class="[
                      box.tone === 'warn' ? 'warn' : 'teal',
                      {
                        active: activeCalloutByFigure[currentFigure(chapter).key] === box.id,
                        dimmed:
                          activeCalloutByFigure[currentFigure(chapter).key] != null &&
                          activeCalloutByFigure[currentFigure(chapter).key] !== box.id,
                      },
                    ]"
                    :style="{
                      left: `${box.x}%`,
                      top: `${box.y}%`,
                      width: `${box.w}%`,
                      height: `${box.h}%`,
                    }"
                    @mouseenter="setActiveCallout(currentFigure(chapter).key, box.id)"
                    @mouseleave="setActiveCallout(currentFigure(chapter).key, null)"
                    @click.stop="toggleCallout(currentFigure(chapter).key, box.id)"
                  >
                    <span class="manual-pin" :class="{ tr: box.pin === 'tr' }">{{ box.id }}</span>
                  </button>
                </div>
              </div>
              <figcaption class="manual-caption">
                <span>{{ currentFigure(chapter).caption }}</span>
                <button
                  type="button"
                  class="text-button"
                  @click="openLightbox(currentFigure(chapter), chapter.title)"
                >
                  <AppIcon name="zoom" :size="14" />放大看图
                </button>
              </figcaption>
            </figure>
          </div>

          <div class="manual-notes-col">
            <ol class="manual-legend">
              <li
                v-for="box in currentFigure(chapter).callouts"
                :key="box.id"
                :class="[
                  box.tone === 'warn' ? 'warn' : 'teal',
                  { active: activeCalloutByFigure[currentFigure(chapter).key] === box.id },
                ]"
                @mouseenter="setActiveCallout(currentFigure(chapter).key, box.id)"
                @mouseleave="setActiveCallout(currentFigure(chapter).key, null)"
                @click="toggleCallout(currentFigure(chapter).key, box.id)"
              >
                <span class="manual-badge">{{ box.id }}</span>
                <div>
                  <b>{{ box.title }}</b>
                  <p>{{ box.desc }}</p>
                </div>
              </li>
            </ol>

            <div class="manual-tips">
              <h3>操作要点</h3>
              <ul>
                <li v-for="(tip, idx) in chapter.tips" :key="idx">{{ tip }}</li>
              </ul>
            </div>
          </div>
        </div>
      </article>
    </div>

    <section class="manual-faq">
      <h2>常见问题与安全红线</h2>
      <div class="manual-faq-grid">
        <div>
          <b>点「确认发送」后对方没收到？</b>
          <p>请先查看确认页上的 DRY-RUN 标识。干跑模式开启时只会验证规则并记录审计，不会真实提交，需由管理员在「发送策略」中关闭干跑。</p>
        </div>
        <div>
          <b>QQ / 163 邮箱连接报认证失败？</b>
          <p>这两类邮箱不支持用网页登录密码连接 IMAP/SMTP，请在邮箱网页版开启 IMAP 服务后生成专用授权码，端口填 993，用户名填完整邮箱地址。</p>
        </div>
        <div>
          <b>AI 会不会自己偷偷发邮件？</b>
          <p>不会。所有个人访问令牌和命名令牌都不具备发信权限，MCP 的工具列表也不会暴露 send 工具；AI 只能写草稿，发出必须经人工在网页确认。</p>
        </div>
        <div>
          <b>审计日志会保存邮件内容或密码吗？</b>
          <p>不会。审计库与账号库物理分离，审计只记录时间、动作、工具、操作者、邮箱 ID、草稿 ID 和原因码，不包含正文、主题、附件字节、令牌或密码。</p>
        </div>
      </div>
    </section>

    <div
      v-if="lightbox"
      class="manual-lightbox"
      role="dialog"
      aria-modal="true"
      :aria-label="`${lightbox.chapterTitle} 大图预览`"
      @click.self="closeLightbox"
    >
      <div class="manual-lightbox-panel">
        <header class="manual-lightbox-head">
          <div>
            <b>{{ lightbox.chapterTitle }}</b>
            <span>{{ lightbox.figure.caption }}</span>
          </div>
          <button type="button" class="secondary" @click="closeLightbox">关闭 (Esc)</button>
        </header>
        <div class="manual-lightbox-stage">
          <div class="manual-shot-frame large">
            <img :src="publicUrl(lightbox.figure.image)" :alt="lightbox.figure.alt" />
            <div class="manual-overlay" aria-hidden="true">
              <button
                v-for="box in lightbox.figure.callouts"
                :key="box.id"
                type="button"
                class="manual-box"
                :class="[
                  box.tone === 'warn' ? 'warn' : 'teal',
                  {
                    active: activeLightboxCallout === box.id,
                    dimmed: activeLightboxCallout != null && activeLightboxCallout !== box.id,
                  },
                ]"
                :style="{
                  left: `${box.x}%`,
                  top: `${box.y}%`,
                  width: `${box.w}%`,
                  height: `${box.h}%`,
                }"
                @mouseenter="setActiveCallout(lightbox.figure.key, box.id)"
                @mouseleave="setActiveCallout(lightbox.figure.key, null)"
                @click.stop="toggleCallout(lightbox.figure.key, box.id)"
              >
                <span class="manual-pin" :class="{ tr: box.pin === 'tr' }">{{ box.id }}</span>
              </button>
            </div>
          </div>
        </div>
        <div class="manual-lightbox-legend">
          <button
            v-for="box in lightbox.figure.callouts"
            :key="box.id"
            type="button"
            class="manual-chip"
            :class="[box.tone === 'warn' ? 'warn' : 'teal', { active: activeLightboxCallout === box.id }]"
            @mouseenter="setActiveCallout(lightbox.figure.key, box.id)"
            @mouseleave="setActiveCallout(lightbox.figure.key, null)"
            @click="toggleCallout(lightbox.figure.key, box.id)"
          >
            <i>{{ box.id }}</i>
            <span>{{ box.title }}：{{ box.desc }}</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
