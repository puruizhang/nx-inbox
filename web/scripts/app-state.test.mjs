import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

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

test("the admin page is a self-scoped read-only audit list", () => {
  assert.doesNotMatch(adminPage, /管理功能暂未开放/);
  assert.match(adminPage, /本页不做用户管理/);
  assert.match(adminPage, /不展示正文、主题、令牌、密码/);
  assert.match(adminPage, /普通用户只能看到自己的记录/);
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
