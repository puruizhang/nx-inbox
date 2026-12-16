import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const REPO_ROOT = join(import.meta.dirname, "..");
const read = (relative: string) => readFileSync(join(REPO_ROOT, relative), "utf8");

test("mail provider samples cover QQ, 163 and enterprise mailboxes", () => {
  const doc = read("deploy/mail-providers.md");
  assert.match(doc, /imap\.qq\.com/);
  assert.match(doc, /smtp\.qq\.com/);
  assert.match(doc, /imap\.163\.com/);
  assert.match(doc, /smtp\.163\.com/);
  assert.match(doc, /授权码/);
  assert.match(doc, /向企业管理员索取/);
  assert.match(doc, /已经发送 `Nx Inbox` 的 client 标识|的 client 标识/);
});

test("operations documentation describes backup, restore and TLS reverse proxy", () => {
  const doc = read("deploy/operations.md");
  assert.match(doc, /backup\.sh/);
  assert.match(doc, /restore\.sh/);
  assert.match(doc, /在线备份/);
  assert.match(doc, /docker compose stop api/);
  assert.match(doc, /manifest\.json/);
  assert.match(doc, /--skip-verify/);
  assert.match(doc, /mail-cache\.sqlite/);
  assert.match(doc, /proxy_http_version 1\.1/);
  assert.match(doc, /proxy_buffering off/);
  assert.match(doc, /client_max_body_size 32m/);
  assert.match(doc, /NX_INBOX_TRUST_PROXY/);
  assert.match(doc, /\/health/);
  assert.match(doc, /MS_REDIRECT_URI/);
  assert.match(doc, /NX_INBOX_COOKIE_SECURE/);
  assert.match(doc, /占位/);
});

test("the compose file has no watcher and the healthcheck runs inside the node image", () => {
  const compose = read("deploy/docker-compose.yml");
  assert.equal(compose.includes("watcher"), false);
  assert.equal(compose.includes("wget"), false);
  assert.match(compose, /node -e .*fetch\('http:\/\/127\.0\.0\.1:8000\/health'\)/);
  assert.match(compose, /不是镜像构建目标/);
  assert.match(compose, /NX_INBOX_AUDIT_PATH:\s*\$\{NX_INBOX_AUDIT_PATH:-\/var\/lib\/nx-inbox\/audit\.sqlite\}/);

  const dockerfile = read("Dockerfile");
  assert.match(dockerfile, /COPY deploy\/backup\.sh deploy\/restore\.sh \.\/deploy\//);
  assert.match(dockerfile, /chmod 755 \/app\/deploy\/backup\.sh \/app\/deploy\/restore\.sh/);

  const configExample = read("deploy/config.example.yaml");
  assert.equal(/\bdelete\b/.test(configExample), false);

  const envExample = read("deploy/.env.example");
  assert.match(envExample, /WEBHOOK_URL/);
  assert.match(envExample, /WEBHOOK_SECRET/);
  assert.match(envExample, /载荷不含正文/);
  assert.match(envExample, /NX_INBOX_COOKIE_SECURE/);
  for (const key of [
    "NX_INBOX_CREDENTIALS_KEY",
    "NX_INBOX_TRUST_PROXY",
    "NX_INBOX_PUBLIC_BASE",
    "NX_INBOX_CACHE_PATH",
    "NX_INBOX_LLM_REVIEW_FAIL_OPEN",
    "NX_INBOX_ALLOW_PRIVATE_MAIL_HOSTS",
    "NX_INBOX_ALLOW_PRIVATE_WEBHOOKS",
    "NX_INBOX_PUSH_RELAY_URL",
    "NX_INBOX_INSTANCE_ID",
  ]) {
    assert.match(envExample, new RegExp(`\\b${key}\\b`));
  }
});

test("README and English README reflect 0.9.1, 18 MCP tools, settings webhook path, 30 delivery logs, and env vars", () => {
  const zh = read("README.md");
  const en = read("README.en.md");
  for (const doc of [zh, en]) {
    assert.match(doc, /Version-0\.9\.1/);
    assert.match(doc, /18/);
    assert.match(doc, /30/);
    assert.doesNotMatch(doc, /最近 50 条|latest 50/i);
    for (const tool of [
      "list_mailbox_connections",
      "connect_imap_mailbox",
      "update_imap_mailbox",
      "start_oauth_connect",
      "set_mailbox_enabled",
      "delete_mailbox_connection",
    ]) {
      assert.match(doc, new RegExp(`\`${tool}\``));
    }
    for (const envVar of [
      "NX_INBOX_TRUST_PROXY",
      "NX_INBOX_CACHE_PATH",
      "NX_INBOX_LLM_REVIEW_FAIL_OPEN",
      "NX_INBOX_PUSH_RELAY_URL",
    ]) {
      assert.match(doc, new RegExp(`\`${envVar}\``));
    }
  }
  assert.match(zh, /设置 → Webhook/);
  assert.doesNotMatch(zh, /管理 → Webhook/);
  assert.match(en, /Settings → Webhooks/);
  assert.doesNotMatch(en, /Manage → Webhooks/);
});
