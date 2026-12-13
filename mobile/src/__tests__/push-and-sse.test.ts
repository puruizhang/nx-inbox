import test from "node:test";
import assert from "node:assert/strict";
import {
  createSseFrameParser,
  MobileSseClient,
  SSE_RECONNECT_BACKOFF_MS,
  type AppStateLike,
  type SseConnectionStatus,
  type SseFrame,
  type XhrLike,
} from "../push/sse-client.ts";
import {
  extractNotificationData,
  resolveNotificationRoute,
  validateUnifiedPushUrl,
  zeroBodyFallbackText,
} from "../push/push-utils.ts";

test("createSseFrameParser handles split chunks across lines, CRLF boundaries, heartbeats, and multi-event packets", () => {
  const events: SseFrame[] = [];
  const comments: string[] = [];
  const parser = createSseFrameParser(
    (frame) => events.push(frame),
    (comment) => comments.push(comment),
  );

  // Chunk 1: BOM + partial heartbeat + split CRLF right between \r and \n
  parser.feed("\uFEFF: heart");
  parser.feed("beat\r");
  parser.feed("\n\r\n");
  assert.equal(comments.length, 1);
  assert.equal(comments[0], "heartbeat");
  assert.equal(events.length, 0);

  // Chunk 2: event split across 3 packets including JSON payload
  parser.feed("id: 42\r\nevent: draft.");
  parser.feed("prepared\r\ndata: {\"resourceId\":");
  parser.feed("\"drf_abc123\"}\r\n\r");
  assert.equal(events.length, 0);

  // Complete trailing \n of \r\n ends the frame without spawning a phantom blank event
  parser.feed("\n");
  assert.deepEqual(events, [
    {
      id: "42",
      event: "draft.prepared",
      data: '{"resourceId":"drf_abc123"}',
    },
  ]);

  // Multi-event chunk with LF endings, heartbeat in between, and multi-line data
  parser.feed(
    [
      "event: approval.requested",
      'data: {"resourceId":"drf_apv_1"}',
      "",
      ": heartbeat",
      "",
      "event: mail.received",
      "data: line1",
      "data: line2",
      "",
      "",
    ].join("\n"),
  );

  assert.equal(events.length, 3);
  assert.deepEqual(events[1], {
    id: "42",
    event: "approval.requested",
    data: '{"resourceId":"drf_apv_1"}',
  });
  assert.deepEqual(events[2], {
    id: "42",
    event: "mail.received",
    data: "line1\nline2",
  });
  assert.deepEqual(comments, ["heartbeat", "heartbeat"]);
});

test("zeroBodyFallbackText returns safe Chinese copy for all 4 events plus push.test and malformed inputs", () => {
  const events = [
    "draft.prepared",
    "approval.requested",
    "draft.expiring",
    "mail.received",
    "push.test",
    "unknown.event",
    null,
    undefined,
    123,
  ] as const;

  const seenTitles = new Set<string>();
  for (const evt of events) {
    const copy = zeroBodyFallbackText(evt);
    assert.ok(copy.title.length > 0);
    assert.ok(copy.body.length > 0);
    assert.equal(copy.title.includes("undefined"), false);
    assert.equal(copy.body.includes("undefined"), false);
    seenTitles.add(copy.title);
  }
  // All 4 main events have distinct Chinese titles
  assert.ok(seenTitles.size >= 5);
  assert.match(zeroBodyFallbackText("approval.requested").title, /确认发送/);
  assert.match(zeroBodyFallbackText("draft.prepared").title, /起草/);
  assert.match(zeroBodyFallbackText("draft.expiring").title, /过期/);
  assert.match(zeroBodyFallbackText("mail.received").title, /新邮件/);
});

test("resolveNotificationRoute maps all 4 events and rejects malformed inputs", () => {
  assert.equal(
    resolveNotificationRoute({ event: "draft.prepared", resourceId: "drf_1" }),
    "/gate/drf_1",
  );
  assert.equal(
    resolveNotificationRoute({ event: "approval.requested", resourceId: "drf_2" }),
    "/gate/drf_2",
  );
  assert.equal(
    resolveNotificationRoute({ event: "draft.expiring", resourceId: "drf_3" }),
    "/gate/drf_3",
  );
  assert.equal(
    resolveNotificationRoute({ event: "mail.received", resourceId: "msg_9" }),
    "/mail/msg_9",
  );
  assert.equal(
    resolveNotificationRoute({
      event: "mail.received",
      resourceId: "msg/9?x=1",
      mailboxId: "mbx_work",
    }),
    "/mail/msg%2F9%3Fx%3D1?mailboxId=mbx_work",
  );

  // Malformed or non-routable payloads
  assert.equal(resolveNotificationRoute(null), null);
  assert.equal(resolveNotificationRoute(undefined), null);
  assert.equal(resolveNotificationRoute("draft.prepared"), null);
  assert.equal(resolveNotificationRoute([]), null);
  assert.equal(resolveNotificationRoute({}), null);
  assert.equal(resolveNotificationRoute({ event: "draft.prepared" }), null);
  assert.equal(resolveNotificationRoute({ event: "draft.prepared", resourceId: "   " }), null);
  assert.equal(resolveNotificationRoute({ event: "draft.prepared", resourceId: ".." }), null);
  assert.equal(resolveNotificationRoute({ event: "draft.prepared", resourceId: "a\nb" }), null);
  assert.equal(resolveNotificationRoute({ event: "push.test", resourceId: "sub_1" }), null);
  assert.equal(resolveNotificationRoute({ event: "unknown.evt", resourceId: "x" }), null);

  // Nested NotificationResponse extraction
  const extracted = extractNotificationData({
    notification: {
      request: {
        content: {
          data: {
            event: "approval.requested",
            resourceId: "drf_nested",
          },
        },
      },
    },
  });
  assert.equal(resolveNotificationRoute(extracted), "/gate/drf_nested");
});

test("validateUnifiedPushUrl enforces HTTPS without credentials or whitespace", () => {
  assert.deepEqual(validateUnifiedPushUrl("https://ntfy.example.com/nx-inbox-123"), {
    ok: true,
    url: "https://ntfy.example.com/nx-inbox-123",
  });
  assert.equal(validateUnifiedPushUrl("http://ntfy.example.com/topic").ok, false);
  assert.equal(validateUnifiedPushUrl("https://user:pass@ntfy.example.com/topic").ok, false);
  assert.equal(validateUnifiedPushUrl("").ok, false);
  assert.equal(validateUnifiedPushUrl("not a url").ok, false);
});

test("MobileSseClient streams XHR slices, pauses in background, reconnects on active, and uses exponential backoff", async () => {
  class FakeXhr implements XhrLike {
    readyState = 0;
    status = 0;
    responseText = "";
    onreadystatechange: (() => void) | null = null;
    onprogress: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    headers: Record<string, string> = {};
    aborted = false;
    url = "";

    open(_method: string, url: string) {
      this.url = url;
      this.readyState = 1;
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    send() {}
    abort() {
      this.aborted = true;
      this.readyState = 4;
      this.onabort?.();
    }
    emitHeaders(status: number) {
      this.status = status;
      this.readyState = 2;
      this.onreadystatechange?.();
    }
    emitChunk(chunk: string) {
      this.status = 200;
      this.readyState = 3;
      this.responseText += chunk;
      this.onprogress?.();
    }
    emitError() {
      this.status = 0;
      this.readyState = 4;
      this.onerror?.();
    }
  }

  let appStateListener: ((state: "active" | "background" | "inactive") => void) | null = null;
  const fakeAppState: AppStateLike = {
    currentState: "active",
    addEventListener(_type, listener) {
      appStateListener = listener as (state: "active" | "background" | "inactive") => void;
      return {
        remove() {
          appStateListener = null;
        },
      };
    },
  };

  const xhrs: FakeXhr[] = [];
  const statuses: SseConnectionStatus[] = [];
  const frames: SseFrame[] = [];

  const client = new MobileSseClient({
    baseUrl: "https://mail.example.com/nx-inbox/",
    sessionToken: "nxs_test_token",
    onEvent: (f) => frames.push(f),
    onStatusChange: (s) => statuses.push(s),
    appState: fakeAppState,
    xhrFactory: () => {
      const x = new FakeXhr();
      xhrs.push(x);
      return x;
    },
    backoffMs: [15, 30, 60, 120],
    staleTimeoutMs: 0,
  });

  assert.deepEqual(SSE_RECONNECT_BACKOFF_MS, [2000, 5000, 15000, 30000]);

  client.start();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(xhrs.length, 1);
  assert.equal(xhrs[0].url, "https://mail.example.com/nx-inbox/api/mobile/events");
  assert.equal(xhrs[0].headers["X-Nx-Session"], "nxs_test_token");

  xhrs[0].emitHeaders(200);
  xhrs[0].emitChunk('event: draft.prepared\ndata: {"resourceId":"drf_sse_1"}\n\n');
  assert.equal(client.getStatus(), "connected");
  assert.equal(frames.length, 1);

  // Drop connection -> exponential backoff reconnect
  xhrs[0].emitError();
  assert.equal(client.getStatus(), "connecting");
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(xhrs.length, 2);

  // Background pauses and aborts active XHR
  appStateListener?.("background");
  assert.equal(client.getStatus(), "offline");
  assert.equal(xhrs[1].aborted, true);

  // Returning active reconnects cleanly
  appStateListener?.("active");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(xhrs.length, 3);
  xhrs[2].emitHeaders(200);
  assert.equal(client.getStatus(), "connected");

  client.stop();
  assert.equal(client.getStatus(), "offline");
  assert.ok(statuses.includes("connected"));
});
