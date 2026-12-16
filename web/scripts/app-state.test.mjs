import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { encodeQrMatrix, renderQrSvg } from "../src/qr.ts";

const source = await readFile(new URL("../src/App.vue", import.meta.url), "utf8");
const mailboxesPage = await readFile(new URL("../src/pages/Mailboxes.vue", import.meta.url), "utf8");
const tokensPage = await readFile(new URL("../src/pages/Tokens.vue", import.meta.url), "utf8");
const draftGatePage = await readFile(new URL("../src/pages/DraftGate.vue", import.meta.url), "utf8");
const connectPage = await readFile(new URL("../src/pages/Connect.vue", import.meta.url), "utf8");
const adminPage = await readFile(new URL("../src/pages/Admin.vue", import.meta.url), "utf8");
const searchPage = await readFile(new URL("../src/pages/Search.vue", import.meta.url), "utf8");
const readPage = await readFile(new URL("../src/pages/Read.vue", import.meta.url), "utf8");
const composePage = await readFile(new URL("../src/pages/Compose.vue", import.meta.url), "utf8");
const styles = await readFile(new URL("../src/style.css", import.meta.url), "utf8");

test("mailbox loading is route-aware", () => {
  assert.match(source, /watch\(\(\) => route\.path, syncShellState, \{ immediate: true \}\)/);
  assert.match(source, /if \(isAuthRoute\(path\)\) \{[\s\S]*?return;/);
  assert.match(
    source,
    /function syncShellState\(path: string, previousPath\?: string\) \{/,
  );
  assert.match(
    source,
    /const enteringShell =\s*previousPath === undefined \|\| isAuthRoute\(previousPath\);[\s\S]*?if \(!enteringShell\) return;/,
  );
  assert.doesNotMatch(source, /onMounted\(\(\) => \{[\s\S]*?loadMailboxes\(\);/);
  assert.match(source, /authError\.value = false;[\s\S]*?loadMailboxes\(\);/);
});

test("auth errors and connect reminder cannot leak across auth routes", () => {
  assert.match(source, /if \(!isAuthRoute\(route\.path\)\) authError\.value = true/);
  assert.match(source, /mailboxesLoaded && !authError && !mailboxes\.length/);
});

test("topbar switches connections and the sidebar lists folders", () => {
  const menuItem = source.match(
    /<button v-for="conn in connections"[\s\S]*?<\/button>/,
  )?.[0];
  assert.ok(menuItem);
  assert.match(menuItem, /conn\.address/);
  assert.match(menuItem, /protocolLabel\(conn\.provider\)/);
  assert.match(menuItem, /statusLabel\(conn\.status, conn\.enabled\)/);
  assert.doesNotMatch(menuItem, /displayName/);
  assert.match(source, /class="folder-link"/);
  assert.match(source, /<h2>文件夹<\/h2>/);
  assert.match(source, /router\.push\(\{ path: "\/mail", query: \{ mailboxId: box\.id \} \}\)/);
  assert.match(source, /route\.path === '\/mail' && box\.id === selectedMailbox/);
});

test("settings mailbox rows show one user connection by address", () => {
  assert.match(mailboxesPage, /<b>\{\{box\.address\}\}<\/b><p>用户连接<\/p>/);
  assert.match(mailboxesPage, /@click="revoke\(box\.id\)"/);
  for (const label of ["已连接", "连接失败", "已停用", "需要重新授权"]) {
    assert.match(mailboxesPage, new RegExp(label));
  }
  assert.match(mailboxesPage, /@click="toggle\(box\)"/);
  assert.match(mailboxesPage, /class="mailbox-actions"/);
  assert.match(styles, /\.mailbox-item\{[^}]*grid-template-columns:28px minmax\(0,1fr\) auto/);
  assert.doesNotMatch(mailboxesPage, /健康/);
  assert.doesNotMatch(mailboxesPage, /运维注入|box\.displayName/);
});

test("mailbox settings and token bindings include OAuth connections", () => {
  for (const page of [mailboxesPage, tokensPage]) {
    assert.match(page, /mailboxes\.value = \[\.\.\.mailboxResult\.mailboxes, \.\.\.\(mailboxResult\.oauth \?\? \[\]\)\]/);
  }
});

test("mailbox menu stacks above the page canvas", () => {
  assert.match(styles, /\.topbar\{[^}]*position:relative;[^}]*overflow:visible;[^}]*z-index:3/);
  assert.match(styles, /\.mailbox-menu\{[^}]*z-index:4/);
});

test("draft gate sends through the REST route with an explicit confirmation and no send token", () => {
  assert.match(draftGatePage, /\/api\/mail\/drafts\/\$\{encodeURIComponent\(String\(route\.params\.draftId\)\)\}\/send/);
  assert.match(draftGatePage, /JSON\.stringify\(\{ confirmed: true \}\)/);
  // 确认权来自本人登录会话，页面不得再把「粘贴发送口令」写成发送前提。
  assert.doesNotMatch(draftGatePage, /发送口令|send[\s_-]?token/i);
});

test("the connect wizard collects optional SMTP settings for the connection", () => {
  assert.match(connectPage, /SMTP 主机/);
  assert.match(connectPage, /smtp_host/);
  assert.match(connectPage, /smtp_port/);
  assert.match(connectPage, /smtp_username/);
  // SMTP 密码复用 IMAP 密码，不新增密码输入框。
  assert.doesNotMatch(connectPage, /SMTP 密码/);
});

test("the admin page is a read-only audit list supporting operator filter", () => {
  assert.doesNotMatch(adminPage, /管理功能暂未开放/);
  assert.match(adminPage, /本页不做用户管理/);
  assert.match(adminPage, /不展示正文、主题、令牌、密码/);
  assert.doesNotMatch(adminPage, /普通用户只能看到自己的记录|留空则看自己的记录|这里只列出你自己的操作/);
  assert.match(adminPage, /成员邮箱或操作者 ID/);
  assert.match(adminPage, /\/api\/audit/);
  for (const field of ["时间", "动作", "工具", "操作者", "邮箱 id", "草稿 id", "原因码"]) {
    assert.match(adminPage, new RegExp(field));
  }
  assert.doesNotMatch(adminPage, /\/api\/account\/audit|\/api\/admin/);
  assert.match(source, /to="\/mail\/drafts"/);
  assert.match(source, /待确认/);
  assert.match(source, /to="\/admin"/);
  assert.match(source, />审计</);
  assert.match(source, /to="\/help\/guide"/);
  assert.match(source, />使用说明</);
  assert.match(source, /to="\/settings\/webhooks"/);
  assert.match(source, />Webhook</);
  assert.match(source, /to="\/settings\/devices"/);
  assert.match(source, />移动设备</);
});

test("search, read, compose and confirm pages follow the mail capability copy", () => {
  assert.match(searchPage, /含正文/);
  assert.match(searchPage, /主题或发件人/);
  assert.match(searchPage, /不是语义检索/);
  assert.doesNotMatch(searchPage, /placeholder="主题或正文"/);
  assert.match(readPage, /下载/);
  assert.match(readPage, /超过 10 MB 上限，不提供下载/);
  assert.match(readPage, /转发/);
  assert.match(readPage, /同一会话/);
  assert.match(readPage, /星标/);
  assert.match(readPage, /v-html="message.html"/);
  assert.match(composePage, /type="file"/);
  assert.match(composePage, /移除/);
  assert.match(draftGatePage, /剩余配额/);
  assert.match(draftGatePage, /打开已发送/);
  assert.match(draftGatePage, /quota_exceeded/);
  assert.match(draftGatePage, /claimed_attachment/);
  assert.doesNotMatch(draftGatePage, /type="file"/);
  assert.match(connectPage, /授权码/);
  assert.match(connectPage, /993/);
  assert.match(connectPage, /完整邮箱/);
  assert.doesNotMatch(connectPage, /imap\.qq\.com|imap\.163\.com|smtp\.qq\.com|smtp\.163\.com/);
});

test("stale mailbox cache is cleared on logout and validated before inbox search", async () => {
  const inboxPage = await readFile(new URL("../src/pages/Inbox.vue", import.meta.url), "utf8");
  assert.match(source, /function clearSelectedFolder\(\) \{[\s\S]*?localStorage\.removeItem\("nx-inbox-mailbox"\)/);
  assert.match(source, /async function logout\(\) \{[\s\S]*?clearSelectedFolder\(\);/);
  assert.match(source, /if \(!visibleFolders\.value\.length\) \{\s*clearSelectedFolder\(\);/);
  assert.match(inboxPage, /if \(!mailboxes\.value\.length\) \{[\s\S]*?localStorage\.removeItem\("nx-inbox-mailbox"\);[\s\S]*?return;/);
  assert.match(inboxPage, /const validIds = new Set\(mailboxes\.value\.map\(\(box\) => box\.id\)\);/);
  assert.match(composePage, /if \(!folder\) return "";/);
});

test("admin management menus and routes are restricted to admin role", async () => {
  const mainSource = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(source, /<div v-if="isAdmin" class="nav-group">\s*<h2>管理<\/h2>/);
  assert.match(source, /<h2>设置<\/h2>/);
  assert.match(mainSource, /const ADMIN_ROUTES = \["\/settings\/send", "\/settings\/members", "\/admin"\];/);
  assert.match(mainSource, /if \(ADMIN_ROUTES\.includes\(to\.path\) && state\.user\?\.role !== "admin"\) return "\/mail";/);
});

test("draft gate renders sent drafts as a success state instead of an error", () => {
  assert.match(draftGatePage, /class="banner-success"/);
  assert.match(draftGatePage, /这封邮件已提交发送/);
  assert.match(draftGatePage, /已发送并按隐私策略清除/);
  assert.doesNotMatch(draftGatePage, /此草稿状态为 \{\{ draft\.status \}\}，不能发送/);
  assert.match(draftGatePage, /<label v-if="draft && isPrepared" class="confirm"/);
  assert.match(styles, /\.banner-success\s*\{/);
});

test("narrow-screen layout uses a collapsible drawer, bottom nav, card tables, and sticky draft gate dock", async () => {
  const appIcon = await readFile(new URL("../src/components/AppIcon.vue", import.meta.url), "utf8");
  const draftsPage = await readFile(new URL("../src/pages/Drafts.vue", import.meta.url), "utf8");
  const approvalsPage = await readFile(new URL("../src/pages/Approvals.vue", import.meta.url), "utf8");

  assert.match(appIcon, /menu:\s*'/);
  assert.match(appIcon, /close:\s*'/);

  assert.match(source, /const mobileNavOpen = ref\(false\)/);
  assert.match(source, /watch\(\(\) => route\.fullPath,\s*\(\) => \{\s*mobileNavOpen\.value = false;\s*\}\)/);
  assert.match(source, /event\.key === "Escape" && mobileNavOpen\.value/);
  assert.match(source, /function chooseFolder\(id: string\) \{[\s\S]*?mobileNavOpen\.value = false;/);
  assert.match(source, /function openInbox\(\) \{[\s\S]*?mobileNavOpen\.value = false;/);
  assert.match(source, /<button class="mobile-menu-btn"[\s\S]*?aria-controls="app-sidebar"[\s\S]*?aria-label="打开导航菜单"/);
  assert.match(source, /<div v-if="mobileNavOpen" class="sidebar-backdrop"[\s\S]*?<nav id="app-sidebar" class="sidebar" :class="\{ open: mobileNavOpen \}"/);
  assert.match(source, /<div class="sidebar-mobile-head">/);
  assert.match(source, /<nav class="mobile-bottom-nav" aria-label="移动端快捷导航">[\s\S]*?to="\/mail\/drafts"[\s\S]*?to="\/mail\/approvals"[\s\S]*?to="\/mail"[\s\S]*?mobileNavOpen = !mobileNavOpen/);

  for (const page of [draftsPage, approvalsPage]) {
    assert.match(page, /<table class="data-table responsive-cards">/);
    assert.match(page, /class="col-subject cell-primary" data-label="主题"/);
    assert.match(page, /class="cell-status" data-label="状态"/);
    assert.match(page, /cell-actions" data-label="操作"/);
  }
  assert.match(approvalsPage, /<tr v-if="!drafts\.length">\s*<td :colspan="bucket === 'rejected' \? 8 : 7">/);

  assert.match(draftGatePage, /<div class="gate-confirm-dock" :class="\{ 'is-prepared': draft && isPrepared \}">/);

  assert.match(styles, /\.mobile-menu-btn,\s*\.sidebar-mobile-head,\s*\.sidebar-backdrop,\s*\.mobile-bottom-nav\s*\{\s*display:\s*none;\s*\}/);
  const mobileMedia = styles.split("@media (max-width: 700px)")[1]?.split("@media (max-width: 420px)")[0] ?? "";
  assert.match(mobileMedia, /\.sidebar\s*\{[^}]*position:\s*fixed;[^}]*transform:\s*translateX\(-104%\);/);
  assert.match(mobileMedia, /\.sidebar\.open\s*\{\s*transform:\s*translateX\(0\);\s*\}/);
  assert.match(mobileMedia, /\.mobile-bottom-nav\s*\{[^}]*position:\s*fixed;[^}]*grid-template-columns:\s*repeat\(4,\s*1fr\);/);
  assert.match(mobileMedia, /\.statusbar\s*\{\s*display:\s*none;\s*\}/);
  assert.match(mobileMedia, /\.kpi-strip\s*\{\s*display:\s*none;\s*\}/);
  assert.match(mobileMedia, /\.data-table\.responsive-cards\s+thead\s*\{\s*display:\s*none;\s*\}/);
  assert.match(mobileMedia, /\.app-shell:has\(\.sidebar\.open\)\s+\.mobile-bottom-nav\s*\{[^}]*pointer-events:\s*none;/);
  assert.match(mobileMedia, /\.gate-confirm-dock\.is-prepared\s*\{[^}]*border-radius:\s*14px;/);
  assert.match(mobileMedia, /\.gate-confirm-dock\.is-prepared\s+\.actions\s*>\s*:is\(button,\s*a\)\s*\{[^}]*min-height:\s*44px;/);
});

test("mailbox settings configure per-connection signatures and compose sends includeSignature", () => {
  assert.match(mailboxesPage, /class="mailbox-entry"/);
  assert.match(mailboxesPage, /class="mailbox-signature-panel"/);
  assert.match(mailboxesPage, /配置签名/);
  assert.match(mailboxesPage, /编辑签名/);
  assert.match(mailboxesPage, /签名（已关闭）/);
  assert.match(mailboxesPage, /默认附加到本邮箱草稿（回复时位于本次正文末尾）/);
  assert.match(mailboxesPage, /maxlength="2000"/);
  assert.match(
    mailboxesPage,
    /\/api\/account\/mailboxes\/\$\{encodeURIComponent\(box\.id\)\}\/signature/,
  );
  assert.match(
    mailboxesPage,
    /signature:\s*signatureDraft\.value,\s*enabled:\s*signatureEnabled\.value/,
  );

  assert.match(composePage, /const activeSender = computed\(/);
  assert.match(composePage, /const useSignature = ref\(true\)/);
  assert.match(composePage, /watch\(mailboxId,/);
  assert.match(composePage, /activeSender\.value\?\.signatureEnabled !== false/);
  assert.match(composePage, /附加本邮箱签名（回复时置于本次正文末尾）/);
  assert.match(composePage, /<pre v-if="useSignature" class="signature-preview">/);
  assert.match(composePage, /to="\/settings\/mailboxes">配置签名<\/router-link>/);
  assert.match(composePage, /to="\/settings\/mailboxes">为当前邮箱配置签名<\/router-link>/);
  assert.match(composePage, /includeSignature:\s*useSignature\.value/);
  assert.doesNotMatch(composePage, /text:\s*[^,\n]*signature/);

  assert.match(styles, /\.mailbox-entry\s*\{/);
  assert.match(styles, /\.mailbox-signature-panel\s*\{/);
  assert.match(styles, /\.signature-field\s*\{/);
  assert.match(styles, /\.signature-preview\s*\{/);
});

test("encodeQrMatrix generates valid finder patterns, timing patterns, and SVG for a 140-char pairing URI", () => {
  const pairingUri =
    "nxinbox://pair?server=https%3A%2F%2Fmail.acme.example%2Fnx-inbox&code=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123456";
  assert.ok(pairingUri.length >= 135 && pairingUri.length <= 150, `unexpected URI len ${pairingUri.length}`);

  const matrix = encodeQrMatrix(pairingUri, "M");
  const size = matrix.length;
  assert.ok(size >= 21 && (size - 17) % 4 === 0, `invalid QR matrix size ${size}`);
  for (const row of matrix) {
    assert.equal(row.length, size);
  }

  for (const [topRow, leftCol] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ]) {
    for (let dr = 0; dr < 7; dr += 1) {
      for (let dc = 0; dc < 7; dc += 1) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        assert.equal(
          matrix[topRow + dr][leftCol + dc],
          dist !== 2,
          `invalid finder module at (${topRow + dr}, ${leftCol + dc})`,
        );
      }
    }
  }

  for (let i = 8; i < size - 8; i += 1) {
    assert.equal(matrix[6][i], i % 2 === 0, `invalid horizontal timing module at col ${i}`);
    assert.equal(matrix[i][6], i % 2 === 0, `invalid vertical timing module at row ${i}`);
  }
  assert.equal(matrix[size - 8][8], true, "dark module must be true");

  // Verify ISO/IEC 18004 MSB-first format information placement matches both copies.
  const copy1 = [];
  for (let i = 0; i <= 5; i += 1) copy1.push(matrix[8][i] ? 1 : 0);
  copy1.push(matrix[8][7] ? 1 : 0, matrix[8][8] ? 1 : 0, matrix[7][8] ? 1 : 0);
  for (let i = 5; i >= 0; i -= 1) copy1.push(matrix[i][8] ? 1 : 0);
  const copy2 = [];
  for (let i = 0; i < 7; i += 1) copy2.push(matrix[size - 1 - i][8] ? 1 : 0);
  for (let i = 8; i >= 1; i -= 1) copy2.push(matrix[8][size - i] ? 1 : 0);
  assert.deepEqual(copy1, copy2, "format info copies must match bit-for-bit");
  const formatVal = copy1.reduce((acc, bit) => (acc << 1) | bit, 0) ^ 0x5412;
  assert.equal((formatVal >>> 13) & 0b11, 0b00, "ECC M indicator bits must sit in MSB positions 14..13");
  let rem = formatVal;
  for (let shift = 4; shift >= 0; shift -= 1) {
    if (rem & (1 << (shift + 10))) rem ^= 0x537 << shift;
  }
  assert.equal(rem, 0, "format info BCH(15,5) remainder must be 0");

  const svg = renderQrSvg(pairingUri, { ecc: "M" });
  assert.match(svg, /^<svg\b[^>]*>/);
  assert.match(svg, /<\/svg>$/);
  assert.match(svg, /<path\b[^>]*\bd="M/);

  const longPayload = `nxinbox://pair?server=https%3A%2F%2Fmail.acme.example%2Fnx-inbox&code=${"x".repeat(190)}`;
  assert.ok(new TextEncoder().encode(longPayload).length > 250);
  const longMatrix = encodeQrMatrix(longPayload, "M");
  assert.ok(longMatrix.length >= 61);
  assert.ok(renderQrSvg(longPayload, { ecc: "L" }).includes("<path "));
});

test("devices page, 401-only auth errors, infected attachment guards, draft gate sync, and pagination fixes are wired", async () => {
  const apiSource = await readFile(new URL("../src/api.ts", import.meta.url), "utf8");
  const mainSource = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  const devicesPage = await readFile(new URL("../src/pages/Devices.vue", import.meta.url), "utf8");
  const approvalsPage = await readFile(new URL("../src/pages/Approvals.vue", import.meta.url), "utf8");
  const verifyPage = await readFile(new URL("../src/pages/Verify.vue", import.meta.url), "utf8");
  const forgotPage = await readFile(new URL("../src/pages/Forgot.vue", import.meta.url), "utf8");
  const signupPage = await readFile(new URL("../src/pages/Signup.vue", import.meta.url), "utf8");
  const mailboxesWebhooks = await readFile(new URL("../src/pages/Webhooks.vue", import.meta.url), "utf8");
  const messageTable = await readFile(new URL("../src/components/MessageTable.vue", import.meta.url), "utf8");

  assert.match(devicesPage, /\/api\/auth\/mobile\/pair/);
  assert.match(devicesPage, /\/api\/account\/sessions/);
  assert.match(devicesPage, /renderQrSvg/);
  assert.doesNotMatch(devicesPage, /https?:\/\//);

  assert.doesNotMatch(apiSource, /nx-inbox-read-token|nx-inbox-send-token/);
  assert.match(apiSource, /if \(res\.status === 401\)/);
  assert.doesNotMatch(apiSource, /res\.status === 401 \|\| res\.status === 403/);
  assert.match(source, /authError\.value = \(e as \{ status\?: number \}\)\.status === 401/);
  assert.match(source, /nx-inbox-connections-changed/);

  assert.match(readPage, /已拦截：检测到恶意软件，禁止下载/);
  assert.match(readPage, /infected_attachment/);
  assert.match(readPage, /file\.scan\?\.status !== "infected"/);
  assert.match(composePage, /infected_attachment/);

  assert.match(draftGatePage, /canConfirm/);
  assert.match(draftGatePage, /你没有该邮箱的发信确认权限，请等待具备确认权限的审批人审核发送。/);
  assert.match(draftGatePage, /ex\.status === 409 \|\| code === "draft_not_sendable"/);
  assert.match(draftGatePage, /llm_off_topic/);
  assert.match(draftGatePage, /llm_review_unavailable/);
  assert.match(draftGatePage, /recipient_not_allowlisted/);
  assert.match(draftGatePage, /infected_attachment/);
  assert.doesNotMatch(draftGatePage, /catch\s*\{\s*\}/);
  assert.match(approvalsPage, /send_unknown:\s*"结果未知"/);
  assert.match(styles, /\.status-badge\.is-send_unknown\s*\{/);

  assert.match(verifyPage, /\/api\/auth\/verify\/resend/);
  assert.match(verifyPage, /v-if="testCode"/);
  assert.match(forgotPage, /v-if="testCode"/);
  assert.match(signupPage, /catch\s*\(/);

  assert.match(connectPage, /nx-inbox-connections-changed/);
  assert.match(mailboxesPage, /nx-inbox-connections-changed/);
  assert.match(tokensPage, /mailboxResult\.shared/);
  assert.doesNotMatch(tokensPage, /\/api\/mail\/mailboxes/);
  assert.match(mailboxesWebhooks, /mailboxResult\.shared/);
  assert.doesNotMatch(mailboxesWebhooks, /\/api\/mail\/mailboxes/);
  assert.match(mainSource, /window\.location\.assign\(publicUrl\(to\.fullPath\)\)/);
  assert.match(messageTable, /encodeURIComponent\(message\.mailboxId\)/);
  assert.match(searchPage, /nextCursor/);
  assert.match(searchPage, /加载更多/);
});
