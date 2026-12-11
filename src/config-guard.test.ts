import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Server } from "node:http";
import { guardConfigFileAtStartup, validateConfigText } from "./config-guard.js";

const REPO_ROOT = join(import.meta.dirname, "..");
const exampleConfig = readFileSync(join(REPO_ROOT, "deploy", "config.example.yaml"), "utf8");

test("the shipped example config passes the startup guard", () => {
  const result = validateConfigText(exampleConfig);
  assert.deepEqual(result.issues, []);
});

function configWith(line: string): string {
  return `${exampleConfig}\n${line}\n`;
}

test("plaintext secrets in the config file fail the guard with a line number", () => {
  const result = validateConfigText(configWith("    IMAP_PASS: hunter2"));
  assert.equal(result.ok, false);
  const issue = result.issues.at(-1)!;
  assert.match(issue.message, /hunter2|不能写明文/);
  assert.equal(issue.line > exampleConfig.split("\n").length, true);
});

test("env references, empty values and placeholders stay allowed on secret lines", () => {
  const result = validateConfigText(
    configWith("    imap_pass_env: NX_INBOX_IMAP_PASS\n    smtp_pass_env: SMTP_PASS\n    ms_secret: replace-me-with-real-secret\n    some_token:"),
  );
  assert.deepEqual(result.issues, []);
});

test("a directly written hourly quota fails the guard and the env variable stays authoritative", () => {
  const result = validateConfigText(configWith("send_guard:\n  hourly_limit: 1"));
  assert.equal(result.ok, false);
  const issue = result.issues.at(-1)!;
  assert.match(issue.message, /NX_INBOX_SEND_HOURLY_LIMIT/);
  assert.ok(issue.line > 0);
});

test("a config file without version: 1 fails the guard", () => {
  const withoutVersion = exampleConfig.replace(/^version: 1\n/m, "");
  const result = validateConfigText(withoutVersion);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((issue) => issue.message.includes("version: 1")), true);
});

test("a missing config file does not block development startup", async () => {
  process.env.NX_INBOX_CONFIG = join(tmpdir(), "nx-inbox-config-missing", "config.yaml");
  try {
    await guardConfigFileAtStartup();
  } finally {
    delete process.env.NX_INBOX_CONFIG;
  }
});

test("non-ENOENT config read failures refuse startup", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-guard-dir-"));
  process.env.NX_INBOX_CONFIG = directory;
  try {
    await assert.rejects(guardConfigFileAtStartup(), { code: "EISDIR" });
  } finally {
    delete process.env.NX_INBOX_CONFIG;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an invalid config file refuses startup with line numbers", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-guard-"));
  const path = join(directory, "config.yaml");
  writeFileSync(path, configWith("    IMAP_PASS: hunter2"));
  process.env.NX_INBOX_CONFIG = path;
  try {
    await assert.rejects(guardConfigFileAtStartup(), /第 \d+ 行/);
  } finally {
    delete process.env.NX_INBOX_CONFIG;
    rmSync(directory, { recursive: true, force: true });
  }
});

const startedApps: Server[] = [];

test("a valid config file starts the app and yaml roles grant nothing: no delete tool", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nx-inbox-guard-start-"));
  const path = join(directory, "config.yaml");
  writeFileSync(path, `${exampleConfig}\nroles:\n  admin:\n    scopes: [read, organize, draft, send, delete]\n`);
  process.env.NX_INBOX_CONFIG = path;
  process.env.NX_INBOX_API_TOKEN = "reader-guard-token";
  try {
    const { createApp } = await import("./server.js");
    const app = await createApp({ auditSink: () => undefined, draftStore: null });
    startedApps.push(app);
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    const address = app.address();
    if (!address || typeof address === "string") throw new Error("not listening");
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer reader-guard-token", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delete", arguments: {} } }),
    });
    const payload = (await response.json()) as { result?: unknown; error?: { message: string } };
    assert.match(payload.error?.message ?? "", /unknown tool: delete/);

    const listed = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer reader-guard-token", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const toolsPayload = (await listed.json()) as { result?: { tools: Array<{ name: string }> } };
    const names = toolsPayload.result?.tools.map((tool) => tool.name) ?? [];
    assert.equal(names.includes("delete"), false);
    assert.equal(names.includes("send"), false);
    delete process.env.NX_INBOX_API_TOKEN;
  } finally {
    delete process.env.NX_INBOX_CONFIG;
    rmSync(directory, { recursive: true, force: true });
  }
});

after(() => {
  for (const app of startedApps) app.close();
});
