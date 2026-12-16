import { ImapFlow } from "imapflow";
import type { ImapConfig, Message, MessageSummary, Provider } from "./providers.js";
import { assertSafeMailHostLiteral, createSafeDnsLookup } from "./security.js";
import {
  buildMailReceivedPayload,
  deliverSignedWebhook,
  type DeliverOptions,
} from "./webhook.js";
import type { WebhookStore, WebhookTarget } from "./webhook-store.js";

export type WatchableConnection = {
  connectionId: string;
  userId: string;
  kind: "imap" | "outlook" | "gmail";
  address: string;
  provider: Provider;
  imapConfig?: ImapConfig;
  webhooks: WebhookTarget[];
  hasMobilePush?: boolean;
  pushUserIds?: string[];
};

export type IdleHandle = {
  stop: () => void;
};

export type MailWatcherDeps = {
  store: WebhookStore;
  loadTargets: () => WatchableConnection[];
  deliver?: typeof deliverSignedWebhook;
  deliverOptions?: DeliverOptions;
  imapFallbackIntervalMs?: number;
  oauthPollIntervalMs?: number;
  enableImapIdle?: boolean;
  idleFactory?: (conn: WatchableConnection, onExists: () => void) => IdleHandle;
  onNewMail?: (conn: WatchableConnection, messages: MessageSummary[]) => void | Promise<void>;
  now?: () => Date;
};

const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const MAX_MESSAGES_PER_PASS = 30;
const IDLE_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000];

function defaultImapIdleFactory(conn: WatchableConnection, onExists: () => void): IdleHandle {
  const config = conn.imapConfig;
  if (!config) return { stop: () => undefined };
  let stopped = false;
  let client: ImapFlow | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffIndex = 0;

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const delay = IDLE_BACKOFF_MS[Math.min(backoffIndex, IDLE_BACKOFF_MS.length - 1)];
    backoffIndex = Math.min(backoffIndex + 1, IDLE_BACKOFF_MS.length - 1);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectLoop();
    }, delay);
    reconnectTimer.unref?.();
  };

  const connectLoop = async () => {
    if (stopped) return;
    try {
      assertSafeMailHostLiteral(config.host);
    } catch {
      return;
    }
    const nextClient = new ImapFlow({
      host: config.host,
      port: config.port,
      secure: true,
      tls: { lookup: createSafeDnsLookup({ respectMailHostEnv: true }) },
      auth: { user: config.user, pass: config.pass },
      clientInfo: { name: "Nx Inbox", version: "0.9.0" },
      logger: false,
      disableAutoIdle: false,
      greetingTimeout: 15_000,
      socketTimeout: 120_000,
    });
    client = nextClient;
    let lock: { release: () => void } | null = null;
    let dropped = false;
    const handleDrop = () => {
      if (dropped) return;
      dropped = true;
      if (client === nextClient) client = null;
      try {
        lock?.release();
      } catch {
      }
      lock = null;
      scheduleReconnect();
    };
    nextClient.on("error", () => {
    });
    nextClient.on("close", handleDrop);
    nextClient.on("exists", () => {
      if (!stopped) onExists();
    });
    try {
      await nextClient.connect();
      if (stopped) {
        nextClient.close();
        return;
      }
      lock = await nextClient.getMailboxLock("INBOX");
      if (stopped) {
        try {
          lock.release();
        } catch {
        }
        lock = null;
        nextClient.close();
        return;
      }
      backoffIndex = 0;
      if (!stopped) onExists();
    } catch {
      try {
        nextClient.close();
      } catch {
      }
      handleDrop();
    }
  };

  void connectLoop();

  return {
    stop: () => {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (client) {
        try {
          client.close();
        } catch {
        }
        client = null;
      }
    },
  };
}

function imapConfigFingerprint(config: ImapConfig): string {
  return `${config.host}:${config.port}:${config.user}:${config.pass}`;
}

export class MailWatcher {
  private readonly deliverFn: typeof deliverSignedWebhook;
  private readonly now: () => Date;
  private readonly imapFallbackIntervalMs: number;
  private readonly oauthPollIntervalMs: number;
  private readonly enableImapIdle: boolean;
  private readonly idleFactory: (conn: WatchableConnection, onExists: () => void) => IdleHandle;

  private started = false;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private readonly idleHandles = new Map<string, { handle: IdleHandle; fingerprint: string }>();
  private readonly pollTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly targetsById = new Map<string, WatchableConnection>();
  private readonly inboxIdCache = new Map<string, string>();
  private readonly inFlight = new Map<string, Promise<{ delivered: number; seeded: boolean }>>();
  private readonly rerunQueued = new Set<string>();

  constructor(private readonly deps: MailWatcherDeps) {
    this.deliverFn = deps.deliver ?? deliverSignedWebhook;
    this.now = deps.now ?? (() => new Date());
    this.imapFallbackIntervalMs = deps.imapFallbackIntervalMs ?? 60_000;
    this.oauthPollIntervalMs = deps.oauthPollIntervalMs ?? 30_000;
    this.enableImapIdle = deps.enableImapIdle ?? true;
    this.idleFactory = deps.idleFactory ?? defaultImapIdleFactory;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.syncWatchers();
    this.syncTimer = setInterval(() => {
      this.syncWatchers();
    }, this.imapFallbackIntervalMs);
    this.syncTimer.unref?.();
  }

  stop(): void {
    this.started = false;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    for (const entry of this.idleHandles.values()) entry.handle.stop();
    this.idleHandles.clear();
    for (const timer of this.pollTimers.values()) clearInterval(timer);
    this.pollTimers.clear();
    this.targetsById.clear();
    this.inboxIdCache.clear();
    this.rerunQueued.clear();
  }

  syncWatchers(): void {
    if (!this.started) return;
    let active: WatchableConnection[];
    try {
      active = this.deps.loadTargets();
    } catch {
      return;
    }
    const nextIds = new Set<string>();
    for (const conn of active) {
      if (!conn.webhooks.length && !conn.hasMobilePush && !conn.pushUserIds?.length) continue;
      nextIds.add(conn.connectionId);
      const isNew = !this.targetsById.has(conn.connectionId);
      this.targetsById.set(conn.connectionId, conn);

      if (conn.kind === "imap" && this.enableImapIdle && conn.imapConfig) {
        const fingerprint = imapConfigFingerprint(conn.imapConfig);
        const existing = this.idleHandles.get(conn.connectionId);
        if (existing && existing.fingerprint !== fingerprint) {
          existing.handle.stop();
          this.idleHandles.delete(conn.connectionId);
        }
        if (!this.idleHandles.has(conn.connectionId)) {
          const handle = this.idleFactory(conn, () => {
            void this.reconcileConnection(conn.connectionId);
          });
          this.idleHandles.set(conn.connectionId, { handle, fingerprint });
        }
      } else {
        const existing = this.idleHandles.get(conn.connectionId);
        if (existing) {
          existing.handle.stop();
          this.idleHandles.delete(conn.connectionId);
        }
      }

      if (!this.pollTimers.has(conn.connectionId)) {
        const intervalMs = conn.kind === "imap" ? this.imapFallbackIntervalMs : this.oauthPollIntervalMs;
        const timer = setInterval(() => {
          void this.reconcileConnection(conn.connectionId);
        }, intervalMs);
        timer.unref?.();
        this.pollTimers.set(conn.connectionId, timer);
      }

      if (isNew) {
        void this.reconcileConnection(conn.connectionId);
      }
    }

    for (const id of [...this.targetsById.keys()]) {
      if (!nextIds.has(id)) {
        this.idleHandles.get(id)?.handle.stop();
        this.idleHandles.delete(id);
        const timer = this.pollTimers.get(id);
        if (timer) clearInterval(timer);
        this.pollTimers.delete(id);
        this.targetsById.delete(id);
        this.inboxIdCache.delete(id);
        this.rerunQueued.delete(id);
      }
    }
  }

  async reconcileConnection(connectionId: string): Promise<{ delivered: number; seeded: boolean }> {
    const conn = this.targetsById.get(connectionId) ?? this.deps.loadTargets().find((c) => c.connectionId === connectionId);
    if (!conn || (!conn.webhooks.length && !conn.hasMobilePush && !conn.pushUserIds?.length)) {
      return { delivered: 0, seeded: false };
    }

    const active = this.inFlight.get(connectionId);
    if (active) {
      this.rerunQueued.add(connectionId);
      await active;
      const next = this.inFlight.get(connectionId);
      return next ? await next : { delivered: 0, seeded: false };
    }

    const run = this.executeReconcile(connectionId);
    this.inFlight.set(connectionId, run);
    try {
      return await run;
    } finally {
      if (this.inFlight.get(connectionId) === run) this.inFlight.delete(connectionId);
      if (this.rerunQueued.delete(connectionId) && this.started) {
        void this.reconcileConnection(connectionId);
      }
    }
  }

  private async executeReconcile(connectionId: string): Promise<{ delivered: number; seeded: boolean }> {
    const conn = this.targetsById.get(connectionId) ?? this.deps.loadTargets().find((c) => c.connectionId === connectionId);
    if (!conn || (!conn.webhooks.length && !conn.hasMobilePush && !conn.pushUserIds?.length)) {
      return { delivered: 0, seeded: false };
    }
    let totalDelivered = 0;
    let wasSeeded = false;

    try {
      const inboxId = await this.resolveInboxMailboxId(conn);
      const since = new Date(this.now().getTime() - LOOKBACK_MS);
      const summaries = (await conn.provider.search("", inboxId, { since, limit: MAX_MESSAGES_PER_PASS })).slice(0, MAX_MESSAGES_PER_PASS);
      const ids = summaries.map((m) => m.id);
      const { seeded, newMessageIds: newIds } = this.deps.store.claimNewMessages(connectionId, ids, { now: this.now() });
      if (seeded) {
        wasSeeded = true;
        return { delivered: 0, seeded: true };
      }
      if (!newIds.length) return { delivered: 0, seeded: false };

      const newSet = new Set(newIds);
      const toDeliver = summaries
        .filter((m) => newSet.has(m.id))
        .sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));

      try {
        await this.deps.onNewMail?.(conn, toDeliver);
      } catch {
      }

      const needsFullRead = conn.webhooks.some((w) => w.includeText);
      for (const summary of toDeliver) {
        let fullMessage: Message | null = null;
        if (needsFullRead) {
          try {
            fullMessage = await conn.provider.read(summary.id, summary.mailboxId);
          } catch {
            fullMessage = null;
          }
        }
        totalDelivered += await this.dispatchMessage(conn, summary, fullMessage);
      }
      return { delivered: totalDelivered, seeded: wasSeeded };
    } catch {
      return { delivered: totalDelivered, seeded: wasSeeded };
    }
  }

  private async resolveInboxMailboxId(conn: WatchableConnection): Promise<string | undefined> {
    const cached = this.inboxIdCache.get(conn.connectionId);
    if (cached) return cached;
    if (conn.kind === "imap") {
      const id = `${conn.connectionId}-${Buffer.from("INBOX").toString("base64url")}`;
      this.inboxIdCache.set(conn.connectionId, id);
      return id;
    }
    try {
      const boxes = await conn.provider.listMailboxes();
      const inbox = boxes.find((b) => b.folderRole === "inbox") ?? boxes[0];
      if (inbox) {
        this.inboxIdCache.set(conn.connectionId, inbox.id);
        return inbox.id;
      }
    } catch {
    }
    return undefined;
  }

  private async dispatchMessage(
    conn: WatchableConnection,
    summary: MessageSummary,
    fullMessage: Message | null,
  ): Promise<number> {
    let delivered = 0;
    const at = this.now().toISOString();
    const hasAttachments = Boolean(fullMessage?.attachments?.length || summary.attachments?.length);
    for (const hook of conn.webhooks) {
      const body = buildMailReceivedPayload({
        at,
        webhookId: hook.id,
        mailboxId: summary.mailboxId,
        connectionId: conn.connectionId,
        messageId: summary.id,
        from: fullMessage?.from || summary.from,
        receivedAt: fullMessage?.receivedAt || summary.receivedAt,
        hasAttachments,
        subject: fullMessage?.subject || summary.subject,
        text: fullMessage?.text ?? "",
        includeSubject: hook.includeSubject,
        includeText: hook.includeText,
      });
      const result = await this.deliverFn(
        { url: hook.url, secret: hook.secret },
        "mail.received",
        body,
        { ...this.deps.deliverOptions, now: this.now },
      );
      this.deps.store.recordDelivery({
        id: result.deliveryId,
        webhookId: hook.id,
        userId: hook.userId,
        event: "mail.received",
        mailboxId: summary.mailboxId,
        messageId: summary.id,
        status: result.ok ? "ok" : "failed",
        httpStatus: result.httpStatus,
        attempts: result.attempts,
        durationMs: result.durationMs,
        errorCode: result.errorCode,
        now: this.now(),
      });
      if (result.ok) delivered += 1;
    }
    return delivered;
  }
}
