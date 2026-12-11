import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { folderRoleFor, GmailProvider, ImapSmtpProvider, inspectImapBodyStructure, MailboxActionError, OutlookProvider, ProviderRegistry, type Provider } from "./providers.js";

const keys = [
  "NX_INBOX_IMAP_HOST",
  "NX_INBOX_IMAP_USER",
  "NX_INBOX_IMAP_PASS",
  "IMAP_HOST",
  "IMAP_USER",
  "IMAP_PASS",
  "NX_INBOX_IMAP_PORT",
  "IMAP_PORT",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
const originalListMailboxes = ImapSmtpProvider.prototype.listMailboxes;
const originalCreateClient = (ImapSmtpProvider.prototype as unknown as Record<string, unknown>).createClient;

type FakeOrganizeClient = {
  usable: boolean;
  connect(): Promise<void>;
  logout(): Promise<void>;
  list(): Promise<Array<{ path: string; name?: string }>>;
  getMailboxLock(path: string): Promise<{ release(): void }>;
  messageFlagsAdd(range: string, flags: string[], options?: { uid?: boolean }): Promise<boolean>;
  messageMove(range: string, destination: string, options?: { uid?: boolean }): Promise<boolean>;
};

function fakeImapClient(folders: string[]) {
  const flagsByUid = new Map<string, Set<string>>();
  const flagsAdds: Array<{ uid: string; flags: string[] }> = [];
  const moves: Array<{ uid: string; destination: string }> = [];
  const client: FakeOrganizeClient = {
    usable: true,
    async connect() {},
    async logout() {},
    async list() {
      return folders.map((path) => ({ path }));
    },
    async getMailboxLock() {
      return { release() {} };
    },
    async messageFlagsAdd(range, flags) {
      flagsAdds.push({ uid: range, flags });
      const seen = flagsByUid.get(range) ?? new Set<string>();
      for (const flag of flags) seen.add(flag);
      flagsByUid.set(range, seen);
      return true;
    },
    async messageMove(range, destination) {
      moves.push({ uid: range, destination });
      return true;
    },
  };
  return { client, flagsByUid, flagsAdds, moves };
}

function installFakeClient(factory: () => FakeOrganizeClient): void {
  (ImapSmtpProvider.prototype as unknown as Record<string, unknown>).createClient = function () {
    return factory();
  };
}

afterEach(() => {
  ImapSmtpProvider.prototype.listMailboxes = originalListMailboxes;
  (ImapSmtpProvider.prototype as unknown as Record<string, unknown>).createClient = originalCreateClient;
  for (const key of keys) {
    const value = original.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("IMAP provider remains a stub without complete credentials", async () => {
  for (const key of keys) delete process.env[key];
  const mailboxes = await new ImapSmtpProvider().listMailboxes();
  assert.equal(mailboxes[0]?.status, "stub");
});

test("IMAP send target reports stub and no SMTP without configuration", () => {
  for (const key of keys) delete process.env[key];
  const provider = new ImapSmtpProvider();
  assert.deepEqual(provider.sendTarget(), { kind: "stub" });
  assert.equal(provider.smtpTransport(), null);

  const imapOnly = new ImapSmtpProvider({
    host: "imap.example.invalid",
    port: 993,
    user: "user@example.test",
    pass: "test-only-password",
  });
  assert.deepEqual(imapOnly.sendTarget(), {
    kind: "unconfigured",
    from: "user@example.test",
  });
  assert.equal(imapOnly.smtpTransport(), null);
});

test("IMAP send delivers once through the injected transport with the connection identity", async () => {
  const sentCopies: Array<{ path: string; raw: string; flags: string[] }> = [];
  const originalWithClient = (ImapSmtpProvider.prototype as unknown as {
    withClient: (fn: (client: unknown) => Promise<void>) => Promise<void>;
  }).withClient;
  (ImapSmtpProvider.prototype as unknown as {
    withClient: (fn: (client: unknown) => Promise<void>) => Promise<void>;
  }).withClient = async function (this: unknown, fn) {
    void this;
    return fn({
      list: async () => [{ path: "Sent", specialUse: "\\Sent", name: "Sent" }],
      append: async (path: string, raw: string, flags: string[]) => {
        sentCopies.push({ path, raw, flags });
      },
    });
  };
  try {
    const provider = new ImapSmtpProvider({
      host: "imap.example.invalid",
      port: 993,
      user: "user@example.test",
      pass: "test-only-password",
      address: "user@example.test",
      smtpHost: "smtp.example.test",
      smtpPort: 465,
    });
    const transports: Array<Record<string, unknown>> = [];
    const transport = provider.smtpTransport((connection) => {
      transports.push(connection as Record<string, unknown>);
      return async (mail) => {
        assert.equal(mail.from, "user@example.test");
        assert.deepEqual(mail.to, ["dest@example.test"]);
        assert.equal(mail.subject, "确认后的主题");
        assert.equal(mail.text, "确认后的正文");
        return { providerMessageId: "smtp-test-1" };
      };
    });
    assert.ok(transport);
    const result = await transport({
      from: "user@example.test",
      to: ["dest@example.test"],
      cc: [],
      bcc: [],
      subject: "确认后的主题",
      text: "确认后的正文",
    });
    assert.equal(result.providerMessageId, "smtp-test-1");
    assert.equal(transports.length, 1);
    assert.deepEqual(transports[0], {
      host: "smtp.example.test",
      port: 465,
      user: "user@example.test",
      pass: "test-only-password",
    });
    assert.equal(sentCopies.length, 1);
    assert.equal(sentCopies[0].path, "Sent");
    assert.deepEqual(sentCopies[0].flags, ["\\Seen"]);
    assert.match(sentCopies[0].raw, /From: user@example\.test/);
    assert.match(sentCopies[0].raw, /To: dest@example\.test/);
  } finally {
    (ImapSmtpProvider.prototype as unknown as {
      withClient: (fn: (client: unknown) => Promise<void>) => Promise<void>;
    }).withClient = originalWithClient;
  }
});

test("IMAP sent-copy append is best effort when no sent folder exists", async () => {
  const prototype = ImapSmtpProvider.prototype as unknown as {
    withClient: (fn: (client: unknown) => Promise<void>) => Promise<void>;
  };
  const originalWithClient = prototype.withClient;
  let appendCalls = 0;
  prototype.withClient = async function (_fn) {
    void _fn;
    throw new Error("unused");
  };
  prototype.withClient = async function (this: unknown, fn) {
    void this;
    return fn({
      list: async () => [{ path: "INBOX" }],
      append: async () => {
        appendCalls += 1;
      },
    });
  };
  try {
    const provider = new ImapSmtpProvider({
      host: "imap.example.invalid",
      port: 993,
      user: "user@example.test",
      pass: "test-only-password",
      smtpHost: "smtp.example.test",
      smtpPort: 587,
    });
    const transport = provider.smtpTransport(() => async () => ({
      providerMessageId: "smtp-test-2",
    }));
    assert.ok(transport);
    const result = await transport({
      from: "user@example.test",
      to: ["dest@example.test"],
      cc: [],
      bcc: [],
      subject: "s",
      text: "b",
    });
    assert.equal(result.providerMessageId, "smtp-test-2");
    assert.equal(appendCalls, 0);
  } finally {
    prototype.withClient = originalWithClient;
  }
});

test("IMAP sent-copy append is skipped when the server already stored the submission", async () => {
  const prototype = ImapSmtpProvider.prototype as unknown as {
    withClient: (fn: (client: unknown) => Promise<void>) => Promise<void>;
  };
  const originalWithClient = prototype.withClient;
  const searchedQueries: unknown[] = [];
  let appendCalls = 0;
  prototype.withClient = async function (this: unknown, fn) {
    void this;
    return fn({
      list: async () => [{ path: "已发送", specialUse: "\\Sent", name: "已发送" }],
      getMailboxLock: async () => ({ release() {} }),
      search: async (query: unknown) => {
        searchedQueries.push(query);
        return [42];
      },
      append: async () => {
        appendCalls += 1;
      },
    });
  };
  try {
    const provider = new ImapSmtpProvider({
      host: "imap.example.invalid",
      port: 993,
      user: "user@example.test",
      pass: "test-only-password",
      address: "user@example.test",
      smtpHost: "smtp.example.test",
      smtpPort: 465,
    });
    const transport = provider.smtpTransport(() => async () => ({
      providerMessageId: "<already-stored@163.com>",
    }));
    assert.ok(transport);
    const result = await transport({
      from: "user@example.test",
      to: ["user@example.test"],
      cc: [],
      bcc: [],
      subject: "s",
      text: "b",
    });
    assert.equal(result.providerMessageId, "<already-stored@163.com>");
    assert.deepEqual(searchedQueries, [
      { header: { "message-id": "<already-stored@163.com>" } },
    ]);
    assert.equal(appendCalls, 0);
  } finally {
    prototype.withClient = originalWithClient;
  }
});

test("IMAP sent-copy append still runs when message-id search finds nothing", async () => {
  const prototype = ImapSmtpProvider.prototype as unknown as {
    withClient: (fn: (client: unknown) => Promise<void>) => Promise<void>;
  };
  const originalWithClient = prototype.withClient;
  let appendCalls = 0;
  prototype.withClient = async function (this: unknown, fn) {
    void this;
    return fn({
      list: async () => [{ path: "Sent", specialUse: "\\Sent", name: "Sent" }],
      getMailboxLock: async () => ({ release() {} }),
      search: async () => [],
      append: async () => {
        appendCalls += 1;
      },
    });
  };
  try {
    const provider = new ImapSmtpProvider({
      host: "imap.example.invalid",
      port: 993,
      user: "user@example.test",
      pass: "test-only-password",
      smtpHost: "smtp.example.test",
      smtpPort: 465,
    });
    const transport = provider.smtpTransport(() => async () => ({
      providerMessageId: "<fresh-submission@example.test>",
    }));
    assert.ok(transport);
    const result = await transport({
      from: "user@example.test",
      to: ["dest@example.test"],
      cc: [],
      bcc: [],
      subject: "s",
      text: "b",
    });
    assert.equal(result.providerMessageId, "<fresh-submission@example.test>");
    assert.equal(appendCalls, 1);
  } finally {
    prototype.withClient = originalWithClient;
  }
});

test("stub providers refuse to send instead of reporting fake success", async () => {
  const draft = {
    mailboxId: "gmail-primary",
    to: ["recipient@example.invalid"],
    subject: "test",
    text: "test",
  };
  await assert.rejects(new GmailProvider().send(draft), /stub mailbox/);
  await assert.rejects(new OutlookProvider().send(draft), /stub mailbox/);
  for (const provider of [new GmailProvider(), new OutlookProvider()]) {
    await assert.rejects(provider.send(draft), (error: unknown) => {
      assert.equal(String((error as Error).message).includes("stub-sent-"), false);
      return true;
    });
  }
});

test("registry does not add the environment IMAP provider twice", async () => {
  process.env.NX_INBOX_IMAP_HOST = "imap.example.invalid";
  process.env.NX_INBOX_IMAP_USER = "user@example.invalid";
  process.env.NX_INBOX_IMAP_PASS = "test-only-password";
  process.env.NX_INBOX_IMAP_PORT = "993";

  let calls = 0;
  ImapSmtpProvider.prototype.listMailboxes = async function () {
    calls += 1;
    return [];
  };

  const registry = new ProviderRegistry([
    {
      host: "imap.example.invalid",
      user: "user@example.invalid",
      pass: "test-only-password",
      port: 993,
    },
  ], false);

  await registry.listMailboxes();
  assert.equal(calls, 1);
});

test("registry lists healthy connections when another provider is disconnected", async () => {
  let healthyCalls = 0;
  let failedCalls = 0;
  const mailbox: import("./providers.js").Mailbox = {
    id: "healthy-INBOX",
    displayName: "INBOX",
    address: "healthy@example.test",
    provider: "imap",
    status: "connected",
    connectionId: "healthy",
  };
  const healthy = {
    kind: "imap" as const,
    matchesMailbox: (id: string) => id.startsWith("healthy-"),
    async listMailboxes() { healthyCalls += 1; return [mailbox]; },
    async search() { return []; },
    async read() { return null; },
    async organize() {},
  } as Provider;
  const disconnected = {
    kind: "gmail" as const,
    matchesMailbox: (id: string) => id.startsWith("offline-"),
    async listMailboxes() { failedCalls += 1; throw new Error("disconnected"); },
    async search() { return []; },
    async read() { return null; },
    async organize() {},
  } as Provider;
  const registry = new ProviderRegistry([], false, false, [healthy, disconnected]);

  assert.deepEqual(await registry.listMailboxes(), [mailbox]);
  const callsBeforeLookup = failedCalls;
  assert.equal(await registry.hasMailbox(mailbox.id), true);
  assert.equal(failedCalls, callsBeforeLookup);
  assert.ok(healthyCalls >= 2);
});

test("registry keeps the first provider error when every configured provider fails", async () => {
  const failingProvider = (id: string, message: string): Provider => ({
    kind: "imap",
    matchesMailbox: (mailboxId) => mailboxId.startsWith(`${id}-`),
    async listMailboxes() { throw new Error(message); },
    async search() { return []; },
    async read() { return null; },
    async organize() {},
  });
  const registry = new ProviderRegistry([], false, false, [
    failingProvider("first", "first failure"),
    failingProvider("second", "second failure"),
  ]);
  await assert.rejects(registry.listMailboxes(), /first failure/);
});

function configuredProvider(overrides: Record<string, unknown> = {}): ImapSmtpProvider {
  return new ImapSmtpProvider({
    host: "imap.example.invalid",
    port: 993,
    user: "user@example.invalid",
    pass: "test-only-password",
    idPrefix: "mx",
    ...overrides,
  });
}

test("organize mark_read adds the Seen flag and stays idempotent", async () => {
  const fake = fakeImapClient(["INBOX", "Archive"]);
  installFakeClient(() => fake.client);
  const provider = configuredProvider();
  const mailboxId = `mx-${Buffer.from("INBOX").toString("base64url")}`;

  await provider.organize("mx-msg-7", mailboxId, "mark_read");
  await provider.organize("mx-msg-7", mailboxId, "mark_read");

  assert.deepEqual(fake.flagsAdds, [
    { uid: "7", flags: ["\\Seen"] },
    { uid: "7", flags: ["\\Seen"] },
  ]);
  assert.equal(fake.flagsByUid.get("7")?.size, 1);
  assert.equal(fake.moves.length, 0);
});

test("organize archive and junk move to the first matching folder", async () => {
  const fake = fakeImapClient(["INBOX", "Archives", "Junk Email", "INBOX.Junk"]);
  installFakeClient(() => fake.client);
  const provider = configuredProvider();
  const mailboxId = `mx-${Buffer.from("INBOX").toString("base64url")}`;

  await provider.organize("mx-msg-9", mailboxId, "archive");
  await provider.organize("mx-msg-9", mailboxId, "junk");

  assert.deepEqual(fake.moves, [
    { uid: "9", destination: "Archives" },
    { uid: "9", destination: "Junk Email" },
  ]);
  assert.equal(fake.flagsAdds.length, 0);
});

test("a connection-level archive folder wins over the lookup order", async () => {
  const fake = fakeImapClient(["INBOX", "Archive"]);
  installFakeClient(() => fake.client);
  const provider = configuredProvider({ archiveFolder: "Custom/Archive" });
  const mailboxId = `mx-${Buffer.from("INBOX").toString("base64url")}`;

  await provider.organize("mx-msg-3", mailboxId, "archive");

  assert.deepEqual(fake.moves, [{ uid: "3", destination: "Custom/Archive" }]);
});

test("organize reports folder_missing and leaves the message in place", async () => {
  const fake = fakeImapClient(["INBOX"]);
  installFakeClient(() => fake.client);
  const provider = configuredProvider();
  const mailboxId = `mx-${Buffer.from("INBOX").toString("base64url")}`;

  await assert.rejects(provider.organize("mx-msg-4", mailboxId, "archive"), (error: unknown) => {
    assert.ok(error instanceof MailboxActionError);
    assert.equal(error.code, "folder_missing");
    assert.deepEqual(error.folders, ["Archive", "Archives", "INBOX.Archive"]);
    return true;
  });
  await assert.rejects(provider.organize("mx-msg-4", mailboxId, "junk"), (error: unknown) => {
    assert.ok(error instanceof MailboxActionError);
    assert.equal(error.code, "folder_missing");
    assert.deepEqual(error.folders, ["Junk", "Junk Email", "INBOX.Junk"]);
    return true;
  });
  assert.equal(fake.moves.length, 0);
});

test("organize can star and move into any listed folder, and still refuses a missing folder", async () => {
  const fake = fakeImapClient(["INBOX", "Projects", "Archive"]);
  const removed: Array<{ uid: string; flags: string[] }> = [];
  (fake.client as unknown as { messageFlagsRemove: (uid: string, flags: string[]) => Promise<boolean> }).messageFlagsRemove =
    async (uid, flags) => {
      removed.push({ uid, flags });
      return true;
    };
  installFakeClient(() => fake.client);
  const provider = configuredProvider();
  const inbox = `mx-${Buffer.from("INBOX").toString("base64url")}`;
  const projects = `mx-${Buffer.from("Projects").toString("base64url")}`;

  await provider.organize("mx-msg-8", inbox, "star");
  await provider.organize("mx-msg-8", inbox, "unstar");
  await provider.organize("mx-msg-8", inbox, "move", { destinationMailboxId: projects });

  assert.deepEqual(fake.flagsAdds, [{ uid: "8", flags: ["\\Flagged"] }]);
  assert.deepEqual(removed, [{ uid: "8", flags: ["\\Flagged"] }]);
  assert.deepEqual(fake.moves, [{ uid: "8", destination: "Projects" }]);
  await assert.rejects(
    provider.organize("mx-msg-8", inbox, "move", { destinationMailboxId: `mx-${Buffer.from("Missing").toString("base64url")}` }),
    (error: unknown) => error instanceof MailboxActionError && error.code === "folder_missing",
  );
});

test("organize refuses stub mailboxes without opening any IMAP connection", async () => {
  const fake = fakeImapClient(["INBOX"]);
  installFakeClient(() => fake.client);
  const provider = new ImapSmtpProvider();

  await assert.rejects(
    provider.organize("imap-msg-1", undefined, "mark_read"),
    /stub mailbox/,
  );
  assert.equal(fake.flagsAdds.length, 0);
  assert.equal(fake.moves.length, 0);
});

test("folderRoleFor recognizes Sina and common Chinese IMAP folder names", () => {
  assert.equal(folderRoleFor("草稿夹"), "drafts");
  assert.equal(folderRoleFor("草稿箱"), "drafts");
  assert.equal(folderRoleFor("INBOX.Draft"), "drafts");
  assert.equal(folderRoleFor("收件箱"), "inbox");
  assert.equal(folderRoleFor("已发邮件"), "sent");
  assert.equal(folderRoleFor("已发送夹"), "sent");
  assert.equal(folderRoleFor("Sent Mail"), "sent");
  assert.equal(folderRoleFor("Spam"), "junk");
  assert.equal(folderRoleFor("垃圾夹"), "junk");
  assert.equal(folderRoleFor("订阅邮件"), "other");
});

test("registry.resolveMailboxId accepts folder ids and connection ids without touching unrelated broken providers", async () => {
  let brokenCalls = 0;
  const boxes: import("./providers.js").Mailbox[] = [
    {
      id: "conn-sina-drafts",
      displayName: "草稿夹",
      address: "user@sina.cn",
      provider: "imap",
      status: "connected",
      connectionId: "conn-sina",
      folderRole: "drafts",
    },
    {
      id: "conn-sina-inbox",
      displayName: "INBOX",
      address: "user@sina.cn",
      provider: "imap",
      status: "connected",
      connectionId: "conn-sina",
      folderRole: "inbox",
    },
  ];
  const healthy: Provider = {
    kind: "imap",
    matchesMailbox: (id) => id.startsWith("conn-sina-"),
    cacheConnectionId: () => "conn-sina",
    async listMailboxes() { return boxes; },
    async search() { return []; },
    async read() { return null; },
    async organize() {},
  };
  const broken: Provider = {
    kind: "imap",
    matchesMailbox: (id) => id.startsWith("conn-broken-"),
    cacheConnectionId: () => "conn-broken",
    async listMailboxes() { brokenCalls += 1; throw new Error("unreachable"); },
    async search() { return []; },
    async read() { return null; },
    async organize() {},
  };
  const registry = new ProviderRegistry([], false, false, [healthy, broken]);

  assert.equal(await registry.resolveMailboxId("conn-sina-drafts"), "conn-sina-drafts");
  assert.equal(await registry.resolveMailboxId("conn-sina"), "conn-sina-inbox");
  assert.equal(brokenCalls, 0);
  assert.equal(await registry.resolveMailboxId("conn-missing"), null);
});

test("inspectImapBodyStructure separates body parts from large attachments and falls back on signed MIME", () => {
  const plan = inspectImapBodyStructure({
    type: "multipart/mixed",
    childNodes: [
      {
        type: "multipart/alternative",
        childNodes: [
          { part: "1.1", type: "text/plain", size: 512 },
          { part: "1.2", type: "text/html", size: 2048 },
        ],
      },
      {
        part: "2",
        type: "application/pdf",
        disposition: "attachment",
        dispositionParameters: { filename: "report.pdf" },
        encoding: "base64",
        size: 4_000_000,
      },
      {
        part: "3",
        type: "text/calendar",
        parameters: { name: "invite.ics" },
        size: 800,
      },
    ],
  });
  assert.equal(plan.fallbackToSource, false);
  assert.equal(plan.textPart, "1.1");
  assert.equal(plan.htmlPart, "1.2");
  assert.equal(plan.calendarPart, "3");
  assert.equal(plan.attachments.length, 2);
  assert.equal(plan.attachments[0]?.name, "report.pdf");
  assert.equal(plan.attachments[0]?.size, 3_000_000);
  assert.equal(plan.attachments[0]?.downloadable, true);

  const signed = inspectImapBodyStructure({
    type: "multipart/signed",
    childNodes: [{ part: "1", type: "text/plain", size: 120 }],
  });
  assert.equal(signed.fallbackToSource, true);
});
