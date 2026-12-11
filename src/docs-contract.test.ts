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

  const envExample = read("deploy/.env.example");
  assert.match(envExample, /WEBHOOK_URL/);
  assert.match(envExample, /WEBHOOK_SECRET/);
  assert.match(envExample, /载荷不含正文/);
  assert.match(envExample, /NX_INBOX_COOKIE_SECURE/);
});
