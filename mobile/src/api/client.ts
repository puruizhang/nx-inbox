import { Platform } from "react-native";
import type {
  DraftId,
  DraftSource,
  DraftStatus,
  FolderRole,
  InstanceId,
  MailboxId,
  MemberRole,
  MobilePlatform,
  MobileSendSummary,
  MobileSessionInfo,
  OrganizeAction,
  RejectReason,
  ServerHealthPayload,
  SessionId,
} from "@contract/index";
import { getSessionToken, setSessionToken } from "@/auth/secure-store";
import { getInstance, updateInstanceSessionMeta, type ServerInstanceRecord } from "@/db/sqlite";
import { buildProbeCandidates, parseServerDateOffsetMs } from "./url-and-gate-utils";

const REFRESH_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
const refreshLocks = new Map<InstanceId, Promise<string | null>>();

export class ApiError extends Error {
  status: number;
  code: string;
  retryAfterSec?: number;
  payload: Record<string, unknown>;

  constructor(
    message: string,
    opts: {
      status: number;
      code?: string;
      retryAfterSec?: number;
      payload?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = "ApiError";
    this.status = opts.status;
    this.code = opts.code ?? "request_failed";
    this.retryAfterSec = opts.retryAfterSec;
    this.payload = opts.payload ?? {};
  }
}

export interface AuthStatusPayload {
  enabled: boolean;
  authenticated: boolean;
  requireVerification: boolean;
  user: {
    email: string;
    verified: boolean;
    laterConnect: boolean;
    hasMailboxes: boolean;
    role: MemberRole;
  } | null;
}

export interface ProbedServerInfo {
  baseUrl: string;
  publicBase: string;
  version: string;
  mobileApiVersion: number;
  clockOffsetMs: number;
  authStatus: AuthStatusPayload;
}

export interface MobileAuthResult {
  sessionToken: string;
  sessionId: SessionId;
  expiresAt: number;
  user: {
    id: string;
    email: string;
    role: MemberRole;
  };
}

export interface DraftSummaryItem {
  id: DraftId;
  mailboxId: MailboxId;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  createdAt: string;
  expiresAt: string;
  dryRun: boolean;
  from: string;
  status: DraftStatus;
  source: DraftSource | "unknown";
  owner?: string;
  ownerEmail?: string;
  rejectReason?: RejectReason | null;
  isApproval?: boolean;
}

export interface DraftAttachmentMeta {
  name: string;
  contentType: string;
  size: number;
}

export interface DraftDetail {
  id: DraftId;
  mailboxId: MailboxId;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  attachments?: DraftAttachmentMeta[];
  status: DraftStatus;
  createdAt: string;
  expiresAt: string;
  dryRun: boolean;
  rejectReason?: RejectReason | null;
  ownerEmail?: string;
}

export interface DraftQuota {
  limit: number;
  used: number;
  remaining: number;
}

export interface DraftRuleWarning {
  code: string;
  message: string;
}

export interface DraftDetailResponse {
  draft: DraftDetail;
  quota: DraftQuota;
  ruleWarnings: DraftRuleWarning[];
  clockOffsetMs: number;
}

export interface MailboxItem {
  id: MailboxId;
  displayName: string;
  address: string;
  provider: string;
  status: string;
  enabled?: boolean;
  connectionId?: string;
  folderRole?: FolderRole;
}

export interface MessageSummary {
  id: string;
  mailboxId: MailboxId;
  subject: string;
  from: string;
  to?: string[];
  receivedAt: string;
  labels: string[];
  unread?: boolean;
  starred?: boolean;
  conversationId?: string;
  attachments?: Array<{ name: string; contentType: string; size: number; scan?: { status: string } }>;
}

export interface PresentedMessage extends MessageSummary {
  text?: string;
  html?: string;
  calendar?: {
    method: string;
    uid: string;
    summary: string;
    start?: string;
    end?: string;
    organizer?: string;
  };
}

export type SessionExpiredListener = (instanceId: InstanceId) => void;
export type ClockOffsetListener = (offsetMs: number) => void;

let sessionExpiredListener: SessionExpiredListener | null = null;
let clockOffsetListener: ClockOffsetListener | null = null;

export function registerSessionExpiredListener(listener: SessionExpiredListener | null): void {
  sessionExpiredListener = listener;
}

export function registerClockOffsetListener(listener: ClockOffsetListener | null): void {
  clockOffsetListener = listener;
}

export function currentMobilePlatform(): MobilePlatform {
  if (Platform.OS === "ios") return "ios";
  if (Platform.OS === "android") return "android";
  return "other";
}

export function defaultDeviceName(): string {
  return Platform.OS === "ios" ? "Nx Inbox iPhone" : Platform.OS === "android" ? "Nx Inbox Android" : "Nx Inbox Mobile";
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const asSeconds = Number(header.trim());
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.ceil(asSeconds);
  }
  const asDate = Date.parse(header);
  if (Number.isFinite(asDate)) {
    return Math.max(1, Math.ceil((asDate - Date.now()) / 1000));
  }
  return undefined;
}

function observeDateHeader(headers: Headers): number {
  const offset = parseServerDateOffsetMs(headers.get("date"));
  if (headers.get("date")) {
    clockOffsetListener?.(offset);
  }
  return offset;
}

async function fetchJsonRaw<T>(
  url: string,
  init: RequestInit = {},
  sessionToken?: string,
): Promise<{ data: T; clockOffsetMs: number; headers: Headers }> {
  const headers: Record<string, string> = {
    accept: "application/json",
    ...((init.body !== undefined ? { "content-type": "application/json" } : {})),
    ...(init.headers as Record<string, string> | undefined),
  };
  // Mobile client injects ONLY X-Nx-Session (never Authorization: Bearer, never Origin).
  if (sessionToken) {
    headers["x-nx-session"] = sessionToken;
  }
  delete headers.authorization;
  delete headers.Authorization;
  delete headers.origin;
  delete headers.Origin;

  const response = await fetch(url, {
    ...init,
    headers,
    credentials: "omit",
  });
  const clockOffsetMs = observeDateHeader(response.headers);
  const contentType = response.headers.get("content-type") ?? "";
  const isJson = contentType.toLowerCase().includes("application/json");
  const payload = isJson ? ((await response.json().catch(() => ({}))) as Record<string, unknown>) : {};

  if (!response.ok) {
    const retryAfterSec =
      response.status === 429 ? parseRetryAfter(response.headers.get("retry-after")) ?? 60 : undefined;
    const message =
      (typeof payload.message === "string" && payload.message) ||
      (typeof payload.error === "string" && payload.error) ||
      `HTTP ${response.status}`;
    const code =
      (typeof payload.error === "string" && payload.error) ||
      (response.status === 401 ? "unauthorized" : response.status === 429 ? "rate_limited" : "request_failed");
    throw new ApiError(message, {
      status: response.status,
      code,
      retryAfterSec,
      payload,
    });
  }

  if (!isJson) {
    throw new ApiError("服务器未返回 JSON 响应，请检查实例地址或反向代理路径", {
      status: response.status,
      code: "invalid_content_type",
    });
  }

  return { data: payload as T, clockOffsetMs, headers: response.headers };
}

export async function probeServer(
  rawUrl: string,
  allowInsecureLan = false,
): Promise<ProbedServerInfo> {
  const { candidates } = buildProbeCandidates(rawUrl, allowInsecureLan);
  let lastError: Error | null = null;

  for (const candidate of candidates) {
    try {
      const { data: health, clockOffsetMs } = await fetchJsonRaw<ServerHealthPayload>(
        `${candidate}/health`,
        { method: "GET" },
      );
      if (health?.ok !== true || health?.service !== "nx-inbox") {
        lastError = new Error("目标服务不是 Nx Inbox 实例");
        continue;
      }
      const { data: authStatus } = await fetchJsonRaw<AuthStatusPayload>(
        `${candidate}/api/auth/status`,
        { method: "GET" },
      );
      return {
        baseUrl: candidate,
        publicBase: typeof health.publicBase === "string" ? health.publicBase : "",
        version: typeof health.version === "string" ? health.version : "0.9.1",
        mobileApiVersion: typeof health.mobileApiVersion === "number" ? health.mobileApiVersion : 1,
        clockOffsetMs,
        authStatus,
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error("无法连接服务器");
    }
  }

  throw lastError ?? new Error("未能探测到 Nx Inbox 服务，请确认地址与子路径");
}

async function performRefreshLocked(instance: ServerInstanceRecord, currentToken: string): Promise<string | null> {
  try {
    const { data } = await fetchJsonRaw<{
      ok: boolean;
      sessionToken: string;
      sessionId: string;
      expiresAt: number;
    }>(
      `${instance.baseUrl}/api/auth/mobile/refresh`,
      { method: "POST" },
      currentToken,
    );
    if (data.ok && data.sessionToken) {
      await setSessionToken(instance.id, data.sessionToken);
      await updateInstanceSessionMeta(instance.id, data.sessionId as SessionId, data.expiresAt);
      return data.sessionToken;
    }
    return currentToken;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      sessionExpiredListener?.(instance.id);
      return null;
    }
    // Non-fatal network failure while still inside valid window: keep current token.
    return currentToken;
  }
}

export async function resolveValidSessionToken(instance: ServerInstanceRecord): Promise<string> {
  const token = await getSessionToken(instance.id);
  if (!token) {
    sessionExpiredListener?.(instance.id);
    throw new ApiError("登录凭证已失效，请重新连接", { status: 401, code: "unauthorized" });
  }
  if (instance.tokenExpiresAt - Date.now() < REFRESH_THRESHOLD_MS) {
    let lock = refreshLocks.get(instance.id);
    if (!lock) {
      lock = performRefreshLocked(instance, token).finally(() => {
        if (refreshLocks.get(instance.id) === lock) {
          refreshLocks.delete(instance.id);
        }
      });
      refreshLocks.set(instance.id, lock);
    }
    const refreshed = await lock;
    if (!refreshed) {
      throw new ApiError("登录会话已过期，请重新登录", { status: 401, code: "unauthorized" });
    }
    return refreshed;
  }
  return token;
}

async function authedRequest<T>(
  instanceId: InstanceId,
  path: string,
  init: RequestInit = {},
): Promise<{ data: T; clockOffsetMs: number }> {
  const instance = await getInstance(instanceId);
  if (!instance) {
    throw new ApiError("未找到当前实例配置", { status: 401, code: "instance_missing" });
  }
  const token = await resolveValidSessionToken(instance);
  try {
    const { data, clockOffsetMs } = await fetchJsonRaw<T>(
      `${instance.baseUrl}${path}`,
      init,
      token,
    );
    return { data, clockOffsetMs };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      sessionExpiredListener?.(instance.id);
    }
    throw error;
  }
}

export const mobileAuthApi = {
  async login(
    baseUrl: string,
    email: string,
    password: string,
    deviceName = defaultDeviceName(),
  ): Promise<MobileAuthResult> {
    const { data } = await fetchJsonRaw<MobileAuthResult>(`${baseUrl}/api/auth/mobile/login`, {
      method: "POST",
      body: JSON.stringify({
        email,
        password,
        deviceName,
        platform: currentMobilePlatform(),
      }),
    });
    return data;
  },

  async pairExchange(
    baseUrl: string,
    code: string,
    deviceName = defaultDeviceName(),
  ): Promise<MobileAuthResult> {
    const { data } = await fetchJsonRaw<MobileAuthResult>(`${baseUrl}/api/auth/mobile/pair/exchange`, {
      method: "POST",
      body: JSON.stringify({
        code,
        deviceName,
        platform: currentMobilePlatform(),
      }),
    });
    return data;
  },

  async logout(instanceId: InstanceId): Promise<void> {
    const instance = await getInstance(instanceId);
    const token = await getSessionToken(instanceId);
    if (instance && token) {
      await fetchJsonRaw(`${instance.baseUrl}/api/auth/mobile/logout`, { method: "POST" }, token).catch(
        () => undefined,
      );
    }
  },

  async signup(baseUrl: string, email: string, password: string): Promise<{ ok: boolean; requiresVerification: boolean }> {
    const { data } = await fetchJsonRaw<{ ok: boolean; requiresVerification: boolean }>(
      `${baseUrl}/api/auth/signup`,
      {
        method: "POST",
        body: JSON.stringify({ email, password, terms: true }),
      },
    );
    return data;
  },

  async verify(baseUrl: string, email: string, code: string): Promise<{ ok: boolean }> {
    const { data } = await fetchJsonRaw<{ ok: boolean }>(`${baseUrl}/api/auth/verify`, {
      method: "POST",
      body: JSON.stringify({ email, code }),
    });
    return data;
  },

  async forgot(baseUrl: string, email: string): Promise<{ ok: boolean; message?: string }> {
    const { data } = await fetchJsonRaw<{ ok: boolean; message?: string }>(`${baseUrl}/api/auth/forgot`, {
      method: "POST",
      body: JSON.stringify({ email }),
    });
    return data;
  },

  async reset(
    baseUrl: string,
    email: string,
    code: string,
    password: string,
  ): Promise<{ ok: boolean }> {
    const { data } = await fetchJsonRaw<{ ok: boolean }>(`${baseUrl}/api/auth/reset`, {
      method: "POST",
      body: JSON.stringify({ email, code, password }),
    });
    return data;
  },
};

export const mobileApi = {
  async listSessions(instanceId: InstanceId): Promise<MobileSessionInfo[]> {
    const { data } = await authedRequest<{ sessions: MobileSessionInfo[] }>(
      instanceId,
      "/api/account/sessions",
    );
    return data.sessions ?? [];
  },

  async revokeSession(instanceId: InstanceId, sessionId: string): Promise<void> {
    await authedRequest<{ ok: boolean }>(
      instanceId,
      `/api/account/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" },
    );
  },

  async getSendSummary(instanceId: InstanceId): Promise<MobileSendSummary> {
    const { data } = await authedRequest<MobileSendSummary>(instanceId, "/api/mobile/send-summary");
    return data;
  },

  async listMailboxes(instanceId: InstanceId, refresh = false): Promise<MailboxItem[]> {
    const q = refresh ? "?refresh=1" : "";
    const { data } = await authedRequest<{ mailboxes: MailboxItem[] }>(
      instanceId,
      `/api/mail/mailboxes${q}`,
    );
    return data.mailboxes ?? [];
  },

  async searchMessages(
    instanceId: InstanceId,
    params: {
      query?: string;
      mailboxId?: string;
      sender?: string;
      since?: string;
      before?: string;
      includeBody?: boolean;
      cursor?: string;
      limit?: number;
      refresh?: boolean;
    } = {},
  ): Promise<{
    messages: MessageSummary[];
    nextCursor: string | null;
    matchScope: string;
  }> {
    const qs = new URLSearchParams();
    if (params.query) qs.set("query", params.query);
    if (params.mailboxId) qs.set("mailboxId", params.mailboxId);
    if (params.sender) qs.set("sender", params.sender);
    if (params.since) qs.set("since", params.since);
    if (params.before) qs.set("before", params.before);
    if (params.includeBody) qs.set("includeBody", "1");
    if (params.cursor) qs.set("cursor", params.cursor);
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.refresh) qs.set("refresh", "1");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const { data } = await authedRequest<{
      messages: MessageSummary[];
      nextCursor: string | null;
      matchScope: string;
    }>(instanceId, `/api/mail/search${suffix}`);
    return data;
  },

  async getMessage(instanceId: InstanceId, messageId: string, mailboxId?: string): Promise<PresentedMessage> {
    const q = mailboxId ? `?mailboxId=${encodeURIComponent(mailboxId)}` : "";
    const { data } = await authedRequest<{ message: PresentedMessage }>(
      instanceId,
      `/api/mail/messages/${encodeURIComponent(messageId)}${q}`,
    );
    return data.message;
  },

  async getThread(instanceId: InstanceId, messageId: string, mailboxId?: string): Promise<MessageSummary[]> {
    const q = mailboxId ? `?mailboxId=${encodeURIComponent(mailboxId)}` : "";
    const { data } = await authedRequest<{ messages: MessageSummary[] }>(
      instanceId,
      `/api/mail/messages/${encodeURIComponent(messageId)}/thread${q}`,
    );
    return data.messages ?? [];
  },

  async organizeMessage(
    instanceId: InstanceId,
    messageId: string,
    body: { mailboxId: string; action: OrganizeAction; destinationMailboxId?: string },
  ): Promise<{ ok: boolean }> {
    const { data } = await authedRequest<{ ok: boolean }>(
      instanceId,
      `/api/mail/messages/${encodeURIComponent(messageId)}/organize`,
      { method: "POST", body: JSON.stringify(body) },
    );
    return data;
  },

  async replyCalendar(
    instanceId: InstanceId,
    body: { messageId: string; mailboxId: string; response: "accept" | "decline" | "tentative"; idempotency_key?: string },
  ): Promise<{ draftId: DraftId; status: DraftStatus; expiresAt: string; dryRun: boolean }> {
    const { data } = await authedRequest<{
      draftId: DraftId;
      status: DraftStatus;
      expiresAt: string;
      dryRun: boolean;
    }>(instanceId, "/api/mail/calendar-replies", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return data;
  },

  async listDrafts(instanceId: InstanceId, status?: DraftStatus): Promise<{ drafts: DraftSummaryItem[]; clockOffsetMs: number }> {
    const q = status ? `?status=${encodeURIComponent(status)}` : "";
    const { data, clockOffsetMs } = await authedRequest<{ drafts: DraftSummaryItem[] }>(
      instanceId,
      `/api/mail/drafts${q}`,
    );
    return { drafts: data.drafts ?? [], clockOffsetMs };
  },

  async listApprovals(
    instanceId: InstanceId,
    bucket: "pending" | "mine" | "rejected" = "pending",
  ): Promise<{ drafts: DraftSummaryItem[]; clockOffsetMs: number }> {
    const { data, clockOffsetMs } = await authedRequest<{ drafts: DraftSummaryItem[] }>(
      instanceId,
      `/api/mail/approvals?bucket=${encodeURIComponent(bucket)}`,
    );
    return { drafts: data.drafts ?? [], clockOffsetMs };
  },

  async getDraftDetail(instanceId: InstanceId, draftId: DraftId): Promise<DraftDetailResponse> {
    const { data, clockOffsetMs } = await authedRequest<{
      draft: DraftDetail;
      quota: DraftQuota;
      ruleWarnings: DraftRuleWarning[];
    }>(instanceId, `/api/mail/drafts/${encodeURIComponent(draftId)}`);
    return {
      draft: data.draft,
      quota: data.quota,
      ruleWarnings: data.ruleWarnings ?? [],
      clockOffsetMs,
    };
  },

  async sendDraft(
    instanceId: InstanceId,
    draftId: DraftId,
    opts: { confirmed: true; dryRun?: boolean },
  ): Promise<{ draftId: DraftId; sent: boolean; dryRun: boolean; status: DraftStatus; sentMailboxId?: MailboxId }> {
    const payload = opts.dryRun ? { confirmed: true, dryRun: true } : { confirmed: true };
    const { data } = await authedRequest<{
      draftId: DraftId;
      sent: boolean;
      dryRun: boolean;
      status: DraftStatus;
      sentMailboxId?: MailboxId;
    }>(instanceId, `/api/mail/drafts/${encodeURIComponent(draftId)}/send`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    return data;
  },

  async rejectDraft(
    instanceId: InstanceId,
    draftId: DraftId,
    reason?: RejectReason,
  ): Promise<{ ok: boolean; status: DraftStatus; reason: RejectReason | null }> {
    const { data } = await authedRequest<{ ok: boolean; status: DraftStatus; reason: RejectReason | null }>(
      instanceId,
      `/api/mail/drafts/${encodeURIComponent(draftId)}/reject`,
      {
        method: "POST",
        body: JSON.stringify(reason ? { reason } : {}),
      },
    );
    return data;
  },

  async createDraft(
    instanceId: InstanceId,
    body: {
      mailboxId: string;
      to: string[];
      cc?: string[];
      bcc?: string[];
      subject: string;
      text: string;
      replyToMessageId?: string;
      idempotency_key?: string;
    },
  ): Promise<{ draftId: DraftId; status: DraftStatus; expiresAt: string; dryRun: boolean }> {
    const { data } = await authedRequest<{
      draftId: DraftId;
      status: DraftStatus;
      expiresAt: string;
      dryRun: boolean;
    }>(instanceId, "/api/mail/drafts", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return data;
  },
};
