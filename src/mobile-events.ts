import type { IncomingMessage, ServerResponse } from "node:http";
import type { MobilePushEventName } from "./mobile-push.js";

export type MobileEventPayload = {
  resourceId: string;
  mailboxId?: string;
  expiresAt?: string;
  at?: string;
};

type StreamClient = {
  res: ServerResponse;
  heartbeat: ReturnType<typeof setInterval>;
  cleanup: () => void;
};

export class MobileEventHub {
  private readonly now: () => Date;
  private readonly maxStreamsPerUser: number;
  private readonly heartbeatIntervalMs: number;
  private readonly streamsByUser = new Map<string, Set<StreamClient>>();

  constructor(
    options: {
      now?: () => Date;
      maxStreamsPerUser?: number;
      heartbeatIntervalMs?: number;
    } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.maxStreamsPerUser = Math.max(1, options.maxStreamsPerUser ?? 3);
    this.heartbeatIntervalMs = Math.max(1_000, options.heartbeatIntervalMs ?? 30_000);
  }

  attach(userId: string, req: IncomingMessage, res: ServerResponse): void {
    let clients = this.streamsByUser.get(userId);
    if (!clients) {
      clients = new Set();
      this.streamsByUser.set(userId, clients);
    }

    // Evict oldest concurrent stream(s) when reconnecting above maxStreamsPerUser.
    while (clients.size >= this.maxStreamsPerUser) {
      const oldest = clients.values().next().value;
      if (!oldest) break;
      oldest.cleanup();
      if (!oldest.res.writableEnded) {
        try {
          oldest.res.end();
        } catch {
        }
      }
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
      if (res.writableEnded) {
        cleanup();
        return;
      }
      try {
        res.write(": heartbeat\n\n");
      } catch {
        cleanup();
      }
    }, this.heartbeatIntervalMs);
    heartbeat.unref?.();

    const client: StreamClient = {
      res,
      heartbeat,
      cleanup: () => cleanup(),
    };

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      const current = this.streamsByUser.get(userId);
      if (current) {
        current.delete(client);
        if (current.size === 0) {
          this.streamsByUser.delete(userId);
        }
      }
      req.off("close", cleanup);
      res.off("close", cleanup);
    };

    clients.add(client);
    req.once("close", cleanup);
    res.once("close", cleanup);
  }

  publish(userId: string, event: MobilePushEventName, data: MobileEventPayload): number {
    const clients = this.streamsByUser.get(userId);
    if (!clients || clients.size === 0) return 0;

    // Strictly zero-body event payload: never includes subject, body, sender, or tokens.
    const sanitized = {
      event,
      resourceId: data.resourceId,
      ...(data.mailboxId ? { mailboxId: data.mailboxId } : {}),
      ...(data.expiresAt ? { expiresAt: data.expiresAt } : {}),
      at: data.at ?? this.now().toISOString(),
    };
    const frame = `event: ${event}\ndata: ${JSON.stringify(sanitized)}\n\n`;

    let delivered = 0;
    for (const client of [...clients]) {
      if (client.res.writableEnded) {
        client.cleanup();
        continue;
      }
      try {
        client.res.write(frame);
        delivered += 1;
      } catch {
        client.cleanup();
      }
    }
    return delivered;
  }

  streamCount(userId?: string): number {
    if (userId !== undefined) {
      return this.streamsByUser.get(userId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.streamsByUser.values()) {
      total += set.size;
    }
    return total;
  }

  closeAll(): void {
    for (const clients of [...this.streamsByUser.values()]) {
      for (const client of [...clients]) {
        client.cleanup();
        if (!client.res.writableEnded) {
          try {
            client.res.end();
          } catch {
          }
        }
      }
    }
    this.streamsByUser.clear();
  }
}
