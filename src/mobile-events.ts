import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { MobilePushEventName } from "./mobile-push.js";

export type MobileEventName = MobilePushEventName | "draft.sent" | "draft.rejected";

export type MobileEventPayload = {
  resourceId: string;
  mailboxId?: string;
  expiresAt?: string;
  at?: string;
};

type BufferedEvent = {
  id: string;
  seq: number;
  frame: string;
};

type StreamClient = {
  res: ServerResponse;
  heartbeat: ReturnType<typeof setInterval>;
  backpressured: boolean;
  sessionTokenHash?: string;
  cleanup: () => void;
};

type UserReplayState = {
  epoch: string;
  seq: number;
  history: BufferedEvent[];
};

export class MobileEventHub {
  private readonly now: () => Date;
  private readonly maxStreamsPerUser: number;
  private readonly maxTotalStreams: number;
  private readonly maxBufferedBytes: number;
  private readonly replayBufferSize: number;
  private readonly maxTrackedUsers: number;
  private readonly heartbeatIntervalMs: number;
  private readonly onConnectionsChanged?: () => void;
  private readonly streamsByUser = new Map<string, Set<StreamClient>>();
  private readonly userReplayState = new Map<string, UserReplayState>();
  private totalStreams = 0;
  private suppressConnectionEvents = false;

  constructor(
    options: {
      now?: () => Date;
      maxStreamsPerUser?: number;
      maxTotalStreams?: number;
      maxBufferedBytes?: number;
      replayBufferSize?: number;
      maxTrackedUsers?: number;
      heartbeatIntervalMs?: number;
      onConnectionsChanged?: () => void;
    } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.maxStreamsPerUser = Math.max(1, options.maxStreamsPerUser ?? 3);
    this.maxTotalStreams = Math.max(1, options.maxTotalStreams ?? 300);
    this.maxBufferedBytes = Math.max(1024, options.maxBufferedBytes ?? 64 * 1024);
    this.replayBufferSize = Math.max(1, options.replayBufferSize ?? 100);
    this.maxTrackedUsers = Math.max(1, options.maxTrackedUsers ?? 1000);
    this.heartbeatIntervalMs = Math.max(1_000, options.heartbeatIntervalMs ?? 30_000);
    this.onConnectionsChanged = options.onConnectionsChanged;
  }

  private evictClient(client: StreamClient): void {
    client.cleanup();
    if (!client.res.writableEnded) {
      try {
        client.res.end();
      } catch {
      }
    }
  }

  private writeWithBackpressure(client: StreamClient, chunk: string): boolean {
    const res = client.res;
    if (res.writableEnded || res.destroyed) {
      client.cleanup();
      return false;
    }
    if (typeof res.writableLength === "number" && res.writableLength > this.maxBufferedBytes) {
      this.evictClient(client);
      return false;
    }
    if (client.backpressured) {
      this.evictClient(client);
      return false;
    }
    try {
      const ok = res.write(chunk);
      if (ok === false) {
        if (typeof res.writableLength === "number" && res.writableLength > this.maxBufferedBytes) {
          this.evictClient(client);
          return false;
        }
        client.backpressured = true;
        res.once("drain", () => {
          client.backpressured = false;
        });
      }
      return true;
    } catch {
      this.evictClient(client);
      return false;
    }
  }

  private parseLastEventId(req: IncomingMessage): string {
    const raw = req.headers?.["last-event-id"];
    if (Array.isArray(raw)) return (raw[0] ?? "").trim();
    return typeof raw === "string" ? raw.trim() : "";
  }

  attach(
    userId: string,
    req: IncomingMessage,
    res: ServerResponse,
    options?: { sessionTokenHash?: string },
  ): void {
    const wasConnected = (this.streamsByUser.get(userId)?.size ?? 0) > 0;
    let clients = this.streamsByUser.get(userId);
    if (!clients) {
      clients = new Set();
      this.streamsByUser.set(userId, clients);
    }

    this.suppressConnectionEvents = true;
    try {
      // Evict oldest concurrent stream(s) when reconnecting above maxStreamsPerUser.
      while (clients.size >= this.maxStreamsPerUser) {
        const oldest = clients.values().next().value;
        if (!oldest) break;
        this.evictClient(oldest);
      }

      if (this.totalStreams >= this.maxTotalStreams) {
        if (clients.size === 0) {
          this.streamsByUser.delete(userId);
        }
        res.writeHead(503, {
          "content-type": "application/json; charset=utf-8",
          "retry-after": "5",
          "cache-control": "no-store",
        });
        res.end(
          JSON.stringify({
            ok: false,
            error: "too_many_streams",
            message: "实时推送连接数已达上限，请稍后重试",
          }),
        );
        return;
      }

      req.setTimeout(0);
      res.setTimeout(0);
      req.socket?.setTimeout(0);

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });

      const readyBody = JSON.stringify({
        ok: true,
        at: this.now().toISOString(),
      });
      res.write(`event: ready\ndata: ${readyBody}\n\n`);

      let cleaned = false;
      const heartbeat = setInterval(() => {
        this.writeWithBackpressure(client, ": heartbeat\n\n");
      }, this.heartbeatIntervalMs);
      heartbeat.unref?.();

      const client: StreamClient = {
        res,
        heartbeat,
        backpressured: false,
        ...(options?.sessionTokenHash ? { sessionTokenHash: options.sessionTokenHash } : {}),
        cleanup: () => cleanup(),
      };

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(heartbeat);
        const current = this.streamsByUser.get(userId);
        if (current?.delete(client)) {
          this.totalStreams = Math.max(0, this.totalStreams - 1);
          if (current.size === 0) {
            this.streamsByUser.delete(userId);
            if (!this.suppressConnectionEvents) {
              this.onConnectionsChanged?.();
            }
          }
        }
        req.off("close", cleanup);
        res.off("close", cleanup);
      };

      if (!this.streamsByUser.has(userId)) {
        this.streamsByUser.set(userId, clients);
      }
      clients.add(client);
      this.totalStreams += 1;
      req.once("close", cleanup);
      res.once("close", cleanup);

      const lastEventId = this.parseLastEventId(req);
      if (lastEventId) {
        this.replaySince(userId, client, lastEventId);
      }
    } finally {
      this.suppressConnectionEvents = false;
      const isConnected = (this.streamsByUser.get(userId)?.size ?? 0) > 0;
      if (wasConnected !== isConnected) {
        this.onConnectionsChanged?.();
      }
    }
  }

  private replaySince(userId: string, client: StreamClient, lastEventId: string): void {
    const [epoch, seqText] = lastEventId.split(":");
    const lastSeq = Number(seqText);
    const state = this.userReplayState.get(userId);
    const currentSeq = state?.seq ?? 0;
    const history = state?.history ?? [];
    const validCursor =
      Boolean(state) &&
      epoch === state!.epoch &&
      Number.isInteger(lastSeq) &&
      lastSeq >= 0 &&
      lastSeq <= currentSeq;

    if (!validCursor) {
      const resyncBody = JSON.stringify({
        reason: "cursor_expired",
        at: this.now().toISOString(),
      });
      this.writeWithBackpressure(client, `event: resync\ndata: ${resyncBody}\n\n`);
      return;
    }

    if (lastSeq === currentSeq) {
      return;
    }

    const oldestSeq = history.length > 0 ? history[0].seq : currentSeq + 1;
    if (lastSeq < oldestSeq - 1) {
      const resyncBody = JSON.stringify({
        reason: "cursor_expired",
        at: this.now().toISOString(),
      });
      this.writeWithBackpressure(client, `event: resync\ndata: ${resyncBody}\n\n`);
      return;
    }

    for (const entry of history) {
      if (entry.seq > lastSeq) {
        if (!this.writeWithBackpressure(client, entry.frame)) {
          return;
        }
      }
    }
  }

  publish(userId: string, event: MobileEventName, data: MobileEventPayload): number {
    // Strictly zero-body event payload: never includes subject, body, sender, or tokens.
    const sanitized = {
      event,
      resourceId: data.resourceId,
      ...(data.mailboxId ? { mailboxId: data.mailboxId } : {}),
      ...(data.expiresAt ? { expiresAt: data.expiresAt } : {}),
      at: data.at ?? this.now().toISOString(),
    };
    let state = this.userReplayState.get(userId);
    if (!state) {
      state = {
        epoch: randomBytes(4).toString("hex"),
        seq: 0,
        history: [],
      };
    } else {
      this.userReplayState.delete(userId);
    }
    this.userReplayState.set(userId, state);
    state.seq += 1;
    const seq = state.seq;
    const id = `${state.epoch}:${seq}`;
    const frame = `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(sanitized)}\n\n`;

    state.history.push({ id, seq, frame });
    if (state.history.length > this.replayBufferSize) {
      state.history.splice(0, state.history.length - this.replayBufferSize);
    }
    while (this.userReplayState.size > this.maxTrackedUsers) {
      let evicted = false;
      for (const candidate of this.userReplayState.keys()) {
        if (!this.streamsByUser.has(candidate)) {
          this.userReplayState.delete(candidate);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }

    const clients = this.streamsByUser.get(userId);
    if (!clients || clients.size === 0) return 0;

    let delivered = 0;
    for (const client of [...clients]) {
      if (this.writeWithBackpressure(client, frame)) {
        delivered += 1;
      }
    }
    return delivered;
  }

  listConnectedUserIds(): string[] {
    const userIds: string[] = [];
    for (const [userId, clients] of this.streamsByUser) {
      if (clients.size > 0) userIds.push(userId);
    }
    return userIds;
  }

  disconnectSession(tokenHash: string): number {
    if (!tokenHash) return 0;
    let disconnected = 0;
    for (const clients of [...this.streamsByUser.values()]) {
      for (const client of [...clients]) {
        if (client.sessionTokenHash === tokenHash) {
          this.evictClient(client);
          disconnected += 1;
        }
      }
    }
    return disconnected;
  }

  disconnectUser(userId: string): number {
    const clients = this.streamsByUser.get(userId);
    if (!clients || clients.size === 0) return 0;
    let disconnected = 0;
    for (const client of [...clients]) {
      this.evictClient(client);
      disconnected += 1;
    }
    return disconnected;
  }

  rotateSessionHash(oldTokenHash: string, newTokenHash: string): void {
    if (!oldTokenHash || !newTokenHash) return;
    for (const clients of this.streamsByUser.values()) {
      for (const client of clients) {
        if (client.sessionTokenHash === oldTokenHash) {
          client.sessionTokenHash = newTokenHash;
        }
      }
    }
  }

  streamCount(userId?: string): number {
    if (userId !== undefined) {
      return this.streamsByUser.get(userId)?.size ?? 0;
    }
    return this.totalStreams;
  }

  closeAll(): void {
    const hadUsers = this.streamsByUser.size > 0;
    this.suppressConnectionEvents = true;
    try {
      for (const clients of [...this.streamsByUser.values()]) {
        for (const client of [...clients]) {
          this.evictClient(client);
        }
      }
      this.streamsByUser.clear();
      this.totalStreams = 0;
    } finally {
      this.suppressConnectionEvents = false;
    }
    if (hadUsers) {
      this.onConnectionsChanged?.();
    }
  }
}
