export type Mailbox = {
  id: string;
  displayName: string;
  address: string;
  provider: string;
  status: string;
  enabled?: boolean;
  connectionId?: string;
  folderRole?: "inbox" | "sent" | "archive" | "junk" | "drafts" | "other";
};
export type Attachment = {
  name: string;
  contentType: string;
  size: number;
  index?: number;
  downloadable?: boolean;
  scan?: { status: "clean" | "infected" | "unavailable"; engine: string; signature?: string };
};
export type CalendarInvite = {
  method: string;
  uid: string;
  summary: string;
  start?: string;
  end?: string;
  organizer?: string;
};
export type Message = {
  id: string;
  mailboxId: string;
  subject: string;
  from: string;
  to?: string[];
  receivedAt: string;
  labels: string[];
  text?: string;
  html?: string;
  attachments?: Attachment[];
  unread?: boolean;
  calendar?: CalendarInvite;
  starred?: boolean;
  conversationId?: string;
};
export type ThreadMessage = {
  id: string;
  mailboxId: string;
  subject: string;
  from: string;
  receivedAt: string;
  unread?: boolean;
  conversationId?: string;
};
export type DraftAttachment = { name: string; contentType: string; size: number };
export type DraftSummary = {
  id: string;
  mailboxId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  status: string;
  createdAt: string;
  expiresAt: string;
  dryRun: boolean;
  source: "web" | "mcp" | "unknown";
};
export type AuditRecord = {
  at: string;
  action: string;
  tool: string;
  actor: string;
  mailboxId: string | null;
  draftId: string | null;
  reason: string | null;
};
export type Quota = { limit: number; used: number; remaining: number };
export type RuleWarning = { code: string; message: string };
export type Draft = {
  id: string;
  mailboxId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  attachments?: DraftAttachment[];
  status: string;
  expiresAt: string;
  dryRun: boolean;
  rejectReason?: string | null;
  ownerEmail?: string;
};
export function token() {
  return localStorage.getItem("nx-inbox-read-token") ?? "";
}
const publicBase = import.meta.env.BASE_URL.replace(/\/$/, "");
export function publicUrl(path: string) {
  return `${publicBase}${path.startsWith("/") ? path : `/${path}`}`;
}
export function currentMcpUrl(): string {
  const path = publicUrl("/mcp");
  if (typeof window === "undefined") return path;
  return `${window.location.origin}${path}`;
}
export type AccessConfig = {
  transport: string;
  path: string;
  mcpUrl: string;
  authorizationHeader: string;
  accessToken: string;
  scopes: string[];
};
export type SyncStatus = {
  state: "live" | "syncing" | "synced" | "error";
  cachedCount: number;
  windowDays: number;
  lastSyncedAt: string | null;
  backfillCompleted: boolean;
  fromCache: boolean;
};
export function sendToken() {
  return localStorage.getItem("nx-inbox-send-token") ?? "";
}
export function setToken(value: string, send = false) {
  localStorage.setItem(
    send ? "nx-inbox-send-token" : "nx-inbox-read-token",
    value,
  );
}
export function protocolLabel(provider: string): string {
  if (provider === "imap") return "IMAP";
  if (provider === "outlook" || provider === "microsoft") return "Microsoft 365";
  if (provider === "gmail") return "Gmail";
  return provider || "邮箱";
}
export function statusLabel(status: string, enabled?: boolean): string {
  if (enabled === false || status === "disabled") return "已停用";
  if (status === "error") return "连接失败";
  if (status === "needs_reauth") return "需要重新授权";
  if (status === "stub") return "示例";
  if (status === "connected") return "已连接";
  return status || "未知";
}
export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
const inFlightGet = new Map<string, Promise<unknown>>();
const shortGetCache = new Map<string, { value: unknown; expiresAt: number }>();
const MAILBOX_LIST_CACHE_MS = 3000;

export function invalidateMailboxListCache() {
  shortGetCache.clear();
}

export async function api<T>(
  path: string,
  init: RequestInit = {},
  useSend = false,
): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  if (method !== "GET" && (path.startsWith("/api/auth/") || path.startsWith("/api/account/"))) {
    shortGetCache.clear();
  }
  const dedupeKey = method === "GET" && path === "/api/mail/mailboxes" ? `${path}:${useSend ? "s" : "r"}` : null;
  if (dedupeKey) {
    const cached = shortGetCache.get(dedupeKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value as T;
    }
    if (inFlightGet.has(dedupeKey)) {
      return inFlightGet.get(dedupeKey) as Promise<T>;
    }
  }
  const run = (async () => {
    const auth = useSend ? sendToken() || token() : token();
    const res = await fetch(publicUrl(path), {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        ...(init.headers ?? {}),
      },
      credentials: "include",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 || res.status === 403)
        window.dispatchEvent(new CustomEvent("nx-inbox-auth-error"));
      throw Object.assign(new Error(data.message || data.error || "请求失败"), {
        status: res.status,
        payload: data,
      });
    }
    if (dedupeKey) {
      shortGetCache.set(dedupeKey, { value: data, expiresAt: Date.now() + MAILBOX_LIST_CACHE_MS });
    }
    return data as T;
  })();
  if (dedupeKey) {
    inFlightGet.set(dedupeKey, run);
    run.finally(() => {
      if (inFlightGet.get(dedupeKey) === run) inFlightGet.delete(dedupeKey);
    });
  }
  return run;
}
export async function downloadFile(path: string): Promise<{ blob: Blob; filename: string }> {
  const auth = token();
  const res = await fetch(publicUrl(path), {
    headers: auth ? { authorization: `Bearer ${auth}` } : {},
    credentials: "include",
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw Object.assign(new Error(data.message || data.error || "下载失败"), {
      status: res.status,
      payload: data,
    });
  }
  const blob = await res.blob();
  const disposition = res.headers.get("content-disposition") ?? "";
  const match = disposition.match(/filename="([^"]+)"/);
  return { blob, filename: match ? decodeURIComponent(match[1]) : "attachment" };
}
