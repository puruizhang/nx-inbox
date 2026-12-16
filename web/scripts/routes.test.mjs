import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("../src/routes.ts", import.meta.url), "utf8");
const mainSource = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
const guideSource = await readFile(new URL("../src/pages/AiGuide.vue", import.meta.url), "utf8");
const manualSource = await readFile(new URL("../src/pages/HelpGuide.vue", import.meta.url), "utf8");
const styleSource = await readFile(new URL("../src/style.css", import.meta.url), "utf8");
const apiDoc = await readFile(new URL("../../deploy/mcp-api.md", import.meta.url), "utf8");
const serverSource = await readFile(new URL("../../src/server.ts", import.meta.url), "utf8");
const paths = [...source.matchAll(/\{\s*path:\s*"([^"]+)"/g)].map((match) => match[1]);

test("root route is explicit and no route redirects back to root", () => {
  assert.ok(paths.includes("/"), "route table must define / explicitly");
  assert.doesNotMatch(source, /redirect:\s*["']\/["']/);
  assert.match(source, /path:\s*"\/:pathMatch\(\.\*\)\*"\s*,\s*redirect:\s*["']\/mail["']/);
});

test("verify-to-root navigation resolves through the explicit root route", () => {
  const catchAll = paths.find((path) => path.includes("pathMatch"));
  assert.equal(paths[0], "/");
  assert.notEqual(catchAll, "/");
});

test("AI guide is declared before the mail catch-all", () => {
  assert.ok(paths.includes("/help/ai"));
  assert.ok(source.indexOf('path: "/help/ai"') < source.indexOf('path: "/:pathMatch(.*)*"'));
  assert.match(source, /path:\s*"\/:pathMatch\(\.\*\)\*"\s*,\s*redirect:\s*["']\/mail["']/);
  assert.doesNotMatch(source, /redirect:\s*["']\/["']/);
});

test("illustrated user guide is login-only, declared before catch-all, and bundles its screenshots", () => {
  assert.ok(paths.includes("/help/guide"));
  assert.ok(source.indexOf('path: "/help/guide"') < source.indexOf('path: "/:pathMatch(.*)*"'));
  assert.doesNotMatch(mainSource, /\[[^\]]*"\/help\/guide"[^\]]*\]/);
  const images = [...manualSource.matchAll(/image:\s*"(\/guide\/[^"]+\.png)"/g)].map((m) => m[1]);
  assert.ok(images.length >= 6, "expected annotated screenshots in HelpGuide.vue");
  for (const img of images) {
    assert.ok(existsSync(new URL(`../public${img}`, import.meta.url)), `missing screenshot ${img}`);
  }
});

test("AI guide fills the approved prompt with the current user's test-site access", () => {
  for (const phrase of [
    "邮箱 MCP",
    "Streamable HTTP",
    "Authorization: Bearer ${token}",
    "列信、搜索、读信、写草稿",
    "必须等我在确认页勾选同意",
    "默认不会真发，你也不要自动发出",
    "复制提示词",
    "已复制",
    "/api/account/access-config",
    "currentMcpUrl",
  ]) assert.match(guideSource, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(guideSource, /接口在：\s*\$\{url\}/);
  assert.doesNotMatch(guideSource, /https:\/\/你的服务地址\/mcp|Bearer 你的访问令牌|页上是占位|不是真实密钥|不是可复制的生产配置/);
  const forbidden = [["49", "234", "41", "69"].join("."), ["imap", "163", "com"].join("."), "NX" + "_INBOX_"].join("|");
  assert.equal(new RegExp(forbidden).test(guideSource), false);
});

test("visual tokens use Nx teal and honor reduced motion", () => {
  assert.match(styleSource, /#0d9488/i);
  assert.match(styleSource, /\.auth-aside\s*\{[^}]*\bposition\s*:\s*relative\b[^}]*\}/);
  assert.match(styleSource, /\.auth-aside(?::|::)before\s*\{[^}]*\bpointer-events\s*:\s*none\b[^}]*\}/);
  assert.equal(/#0073ea|#0060b9/i.test(styleSource), false);
  assert.match(styleSource, /@media\(prefers-reduced-motion:reduce\)/);
});

test("access policy and settings pages are declared before the mail id catch-all", () => {
  for (const path of [
    "/settings/send",
    "/settings/tokens",
    "/settings/members",
    "/settings/webhooks",
    "/settings/devices",
    "/mail/approvals",
    "/mail/approvals/:draftId",
  ]) {
    assert.ok(paths.includes(path), path);
  }
  assert.ok(paths.indexOf("/settings/devices") < paths.indexOf("/:pathMatch(.*)*"));
  assert.ok(paths.indexOf("/mail/approvals") < paths.indexOf("/mail/:id"));
  assert.ok(paths.indexOf("/mail/approvals/:draftId") < paths.indexOf("/mail/:id"));
});

test("the draft queue route is declared before the confirmation page", () => {
  const list = paths.indexOf("/mail/drafts");
  const detail = paths.indexOf("/mail/drafts/:draftId");
  assert.ok(list >= 0, "missing /mail/drafts");
  assert.ok(detail > list);
});

test("the API reference lists exactly the tools implemented by tools/list", () => {
  const implemented = [...serverSource.matchAll(/^\s{4}name:\s*"([a-z_]+)",$/gm)].map((match) => match[1]);
  assert.ok(implemented.includes("send"), "server tools array must be parsed");
  const toolsSection = apiDoc.split("## 工具一览")[1].split("## ")[0];
  const documented = [...toolsSection.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]);
  assert.deepEqual([...documented].sort(), [...implemented].sort());
  assert.match(apiDoc, /个人访问令牌不能发信/);
  assert.match(apiDoc, /confirmed/);
  for (const code of [
    "durable_store_unavailable",
    "idempotency_conflict",
    "quota_exceeded",
    "from_mismatch",
    "stub_mailbox",
    "smtp_not_configured",
    "send_in_progress",
    "folder_missing",
    "mailbox_exists",
    "oauth_not_configured",
    "empty_body",
    "leftover_placeholder",
    "duplicate",
  ]) {
    assert.match(apiDoc, new RegExp(code));
  }
});
