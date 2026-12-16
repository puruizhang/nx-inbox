import type { AppStateStatus } from "react-native";

export type SseConnectionStatus = "connected" | "connecting" | "offline";

export interface SseFrame {
  event: string;
  data: string;
  id?: string;
}

export interface SseFrameParser {
  feed: (chunk: string) => void;
  flush: () => void;
  reset: () => void;
}

export const SSE_RECONNECT_BACKOFF_MS = [2000, 5000, 15000, 30000] as const;
const DEFAULT_STALE_TIMEOUT_MS = 75_000;

export function createSseFrameParser(
  onEvent: (frame: SseFrame) => void,
  onComment?: (comment: string) => void,
): SseFrameParser {
  let buffer = "";
  let started = false;
  let eventName = "";
  let dataLines: string[] = [];
  let lastEventId: string | undefined;

  const dispatchIfReady = () => {
    if (dataLines.length === 0 && !eventName) {
      return;
    }
    if (dataLines.length > 0) {
      onEvent({
        event: eventName || "message",
        data: dataLines.join("\n"),
        ...(lastEventId !== undefined ? { id: lastEventId } : {}),
      });
    }
    eventName = "";
    dataLines = [];
  };

  const processLine = (line: string) => {
    if (line === "") {
      dispatchIfReady();
      return;
    }
    if (line.startsWith(":")) {
      onComment?.(line.slice(1).trim());
      return;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    const rawValue = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;

    switch (field) {
      case "event":
        eventName = value;
        break;
      case "data":
        dataLines.push(value);
        break;
      case "id":
        if (!value.includes("\0")) {
          lastEventId = value;
        }
        break;
      default:
        break;
    }
  };

  const consumeBuffer = (isFinal: boolean) => {
    if (!started && buffer.length > 0) {
      started = true;
      if (buffer.charCodeAt(0) === 0xfeff) {
        buffer = buffer.slice(1);
      }
    }

    let cursor = 0;
    while (cursor < buffer.length) {
      let eolIdx = -1;
      for (let i = cursor; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch === "\n" || ch === "\r") {
          eolIdx = i;
          break;
        }
      }

      if (eolIdx === -1) {
        break;
      }

      if (buffer[eolIdx] === "\r") {
        // Wait for next chunk in case CRLF (\r\n) was split across packet boundary.
        if (eolIdx === buffer.length - 1 && !isFinal) {
          break;
        }
        const line = buffer.slice(cursor, eolIdx);
        cursor = buffer[eolIdx + 1] === "\n" ? eolIdx + 2 : eolIdx + 1;
        processLine(line);
      } else {
        const line = buffer.slice(cursor, eolIdx);
        cursor = eolIdx + 1;
        processLine(line);
      }
    }

    buffer = cursor > 0 ? buffer.slice(cursor) : buffer;

    if (isFinal) {
      if (buffer.length > 0) {
        processLine(buffer);
        buffer = "";
      }
      dispatchIfReady();
    }
  };

  return {
    feed(chunk: string) {
      if (!chunk) return;
      buffer += chunk;
      consumeBuffer(false);
    },
    flush() {
      consumeBuffer(true);
    },
    reset() {
      buffer = "";
      started = false;
      eventName = "";
      dataLines = [];
      lastEventId = undefined;
    },
  };
}

export interface XhrLike {
  readyState: number;
  status: number;
  responseText: string;
  onreadystatechange: (() => void) | null;
  onprogress: (() => void) | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  open: (method: string, url: string, async?: boolean) => void;
  setRequestHeader: (name: string, value: string) => void;
  send: () => void;
  abort: () => void;
}

export interface AppStateSubscriptionLike {
  remove: () => void;
}

export interface AppStateLike {
  currentState?: AppStateStatus;
  addEventListener: (
    type: "change",
    listener: (state: AppStateStatus) => void,
  ) => AppStateSubscriptionLike;
}

export interface MobileSseClientOptions {
  baseUrl: string;
  sessionToken?: string;
  getSessionToken?: () => Promise<string | null>;
  onEvent: (frame: SseFrame) => void;
  onStatusChange?: (status: SseConnectionStatus) => void;
  onUnauthorized?: () => void;
  appState?: AppStateLike | null;
  xhrFactory?: () => XhrLike;
  backoffMs?: readonly number[];
  staleTimeoutMs?: number;
}

declare const require: ((id: string) => unknown) | undefined;

function resolveDefaultAppState(): AppStateLike | null {
  try {
    if (typeof require === "function") {
      const rn = require("react-native") as { AppState?: AppStateLike } | undefined;
      if (rn?.AppState && typeof rn.AppState.addEventListener === "function") {
        return rn.AppState;
      }
    }
  } catch {
  }
  return null;
}

export class MobileSseClient {
  private readonly baseUrl: string;
  private readonly staticToken?: string;
  private readonly getSessionToken?: () => Promise<string | null>;
  private readonly onEvent: (frame: SseFrame) => void;
  private readonly onStatusChange?: (status: SseConnectionStatus) => void;
  private readonly onUnauthorized?: () => void;
  private readonly appState: AppStateLike | null;
  private readonly xhrFactory: () => XhrLike;
  private readonly backoffMs: readonly number[];
  private readonly staleTimeoutMs: number;

  private status: SseConnectionStatus = "offline";
  private running = false;
  private pausedForBackground = false;
  private attempt = 0;
  private activeXhr: XhrLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  private appStateSub: AppStateSubscriptionLike | null = null;
  private connectEpoch = 0;
  private lastEventId: string | null = null;

  constructor(options: MobileSseClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.staticToken = options.sessionToken;
    this.getSessionToken = options.getSessionToken;
    this.onEvent = options.onEvent;
    this.onStatusChange = options.onStatusChange;
    this.onUnauthorized = options.onUnauthorized;
    this.appState = options.appState === undefined ? resolveDefaultAppState() : options.appState;
    this.xhrFactory = options.xhrFactory ?? (() => new XMLHttpRequest() as unknown as XhrLike);
    this.backoffMs = options.backoffMs?.length ? options.backoffMs : SSE_RECONNECT_BACKOFF_MS;
    this.staleTimeoutMs = options.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS;
  }

  getStatus(): SseConnectionStatus {
    return this.status;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.attempt = 0;

    if (this.appState) {
      this.pausedForBackground = this.appState.currentState === "background";
      this.appStateSub = this.appState.addEventListener("change", this.handleAppStateChange);
    } else {
      this.pausedForBackground = false;
    }

    if (this.pausedForBackground) {
      this.setStatus("offline");
      return;
    }

    void this.connect();
  }

  stop(): void {
    if (!this.running && this.status === "offline") return;
    this.running = false;
    this.pausedForBackground = false;
    this.connectEpoch += 1;
    this.clearTimers();
    this.abortActiveXhr();
    this.appStateSub?.remove();
    this.appStateSub = null;
    this.setStatus("offline");
  }

  private setStatus(next: SseConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.onStatusChange?.(next);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.staleTimer !== null) {
      clearTimeout(this.staleTimer);
      this.staleTimer = null;
    }
  }

  private resetStaleWatchdog(xhr: XhrLike, epoch: number): void {
    if (this.staleTimer !== null) {
      clearTimeout(this.staleTimer);
      this.staleTimer = null;
    }
    if (this.staleTimeoutMs <= 0 || !this.running || this.pausedForBackground) {
      return;
    }
    this.staleTimer = setTimeout(() => {
      if (!this.running || this.pausedForBackground || this.connectEpoch !== epoch) return;
      if (this.activeXhr === xhr) {
        xhr.abort();
      }
    }, this.staleTimeoutMs);
  }

  private abortActiveXhr(): void {
    const xhr = this.activeXhr;
    this.activeXhr = null;
    if (xhr) {
      xhr.onreadystatechange = null;
      xhr.onprogress = null;
      xhr.onload = null;
      xhr.onerror = null;
      xhr.onabort = null;
      try {
        xhr.abort();
      } catch {
      }
    }
  }

  private readonly handleAppStateChange = (nextState: AppStateStatus): void => {
    if (!this.running) return;
    if (nextState === "background") {
      if (this.pausedForBackground) return;
      this.pausedForBackground = true;
      this.connectEpoch += 1;
      this.clearTimers();
      this.abortActiveXhr();
      this.setStatus("offline");
      return;
    }
    if (nextState === "active" && this.pausedForBackground) {
      this.pausedForBackground = false;
      this.attempt = 0;
      void this.connect();
    }
  };

  private scheduleReconnect(): void {
    if (!this.running || this.pausedForBackground) {
      this.setStatus("offline");
      return;
    }
    if (this.reconnectTimer !== null) return;
    const delayMs = this.backoffMs[Math.min(this.attempt, this.backoffMs.length - 1)] ?? 30_000;
    this.attempt += 1;
    this.setStatus("connecting");
    const epoch = this.connectEpoch;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running || this.pausedForBackground || this.connectEpoch !== epoch) {
        return;
      }
      void this.connect();
    }, delayMs);
  }

  private async connect(): Promise<void> {
    if (!this.running || this.pausedForBackground) return;
    this.clearTimers();
    this.abortActiveXhr();

    const epoch = ++this.connectEpoch;
    this.setStatus("connecting");

    let token: string | null = this.staticToken ?? null;
    if (this.getSessionToken) {
      try {
        token = await this.getSessionToken();
      } catch {
        token = null;
      }
    }

    if (!this.running || this.pausedForBackground || this.connectEpoch !== epoch) {
      return;
    }
    if (!token) {
      this.setStatus("offline");
      return;
    }

    const xhr = this.xhrFactory();
    this.activeXhr = xhr;

    let lastIndex = 0;
    let settled = false;
    let unauthorized = false;

    const parser = createSseFrameParser(
      (frame) => {
        if (this.connectEpoch !== epoch) return;
        if (frame.id) {
          this.lastEventId = frame.id;
        }
        this.onEvent(frame);
      },
      () => {
        if (this.connectEpoch !== epoch) return;
        this.resetStaleWatchdog(xhr, epoch);
      },
    );

    const drainProgress = () => {
      const text = typeof xhr.responseText === "string" ? xhr.responseText : "";
      if (text.length > lastIndex) {
        const chunk = text.slice(lastIndex);
        lastIndex = text.length;
        parser.feed(chunk);
        this.resetStaleWatchdog(xhr, epoch);
      }
    };

    const settleFailureOrClose = () => {
      if (settled) return;
      settled = true;
      if (this.staleTimer !== null) {
        clearTimeout(this.staleTimer);
        this.staleTimer = null;
      }
      if (this.activeXhr === xhr) {
        this.activeXhr = null;
      }
      if (!this.running || this.pausedForBackground || this.connectEpoch !== epoch) {
        return;
      }
      if (unauthorized || xhr.status === 401 || xhr.status === 403) {
        this.running = false;
        this.setStatus("offline");
        if (xhr.status === 401) {
          this.onUnauthorized?.();
        }
        return;
      }
      this.scheduleReconnect();
    };

    xhr.onreadystatechange = () => {
      if (this.connectEpoch !== epoch) return;
      if (xhr.readyState >= 2) {
        if (xhr.status === 401 || xhr.status === 403) {
          unauthorized = true;
          xhr.abort();
          settleFailureOrClose();
          return;
        }
        if (xhr.status === 200) {
          this.attempt = 0;
          this.setStatus("connected");
          this.resetStaleWatchdog(xhr, epoch);
        }
      }
      if (xhr.readyState === 3) {
        drainProgress();
      }
      if (xhr.readyState === 4) {
        if (xhr.status === 200) {
          drainProgress();
          parser.flush();
        }
        settleFailureOrClose();
      }
    };

    xhr.onprogress = () => {
      if (this.connectEpoch !== epoch) return;
      if (xhr.status === 200) {
        this.attempt = 0;
        this.setStatus("connected");
      }
      drainProgress();
    };

    xhr.onload = () => {
      if (this.connectEpoch !== epoch) return;
      if (xhr.status === 200) {
        drainProgress();
        parser.flush();
      }
      settleFailureOrClose();
    };

    xhr.onerror = () => {
      if (this.connectEpoch !== epoch) return;
      settleFailureOrClose();
    };

    xhr.onabort = () => {
      if (this.connectEpoch !== epoch) return;
      settleFailureOrClose();
    };

    xhr.open("GET", `${this.baseUrl}/api/mobile/events`, true);
    xhr.setRequestHeader("Accept", "text/event-stream");
    xhr.setRequestHeader("Cache-Control", "no-cache");
    xhr.setRequestHeader("X-Nx-Session", token);
    if (this.lastEventId) {
      xhr.setRequestHeader("Last-Event-ID", this.lastEventId);
    }
    xhr.send();
  }
}
