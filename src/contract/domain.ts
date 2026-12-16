declare const brand: unique symbol;
export type Brand<T, Name extends string> = T & { readonly [brand]: Name };

export type InstanceId = Brand<string, "InstanceId">;
export type SessionId = Brand<string, "SessionId">;
export type ConnectionId = Brand<string, "ConnectionId">;
export type MailboxId = Brand<string, "MailboxId">;
export type MessageId = Brand<string, "MessageId">;
export type DraftId = Brand<string, "DraftId">;

export type MemberRole = "member" | "approver" | "admin";

export type DraftStatus = "prepared" | "rejected" | "expired" | "sending" | "send_unknown" | "sent";

export type DraftSource = "web" | "mcp";

export type RejectReason =
  | "wrong_recipient"
  | "wrong_content"
  | "not_needed"
  | "policy"
  | "other";

export const REJECT_REASON_OPTIONS: ReadonlyArray<{ value: RejectReason; label: string }> = [
  { value: "wrong_recipient", label: "收件人有误" },
  { value: "wrong_content", label: "内容有误" },
  { value: "not_needed", label: "不再需要发送" },
  { value: "policy", label: "不符合发送策略" },
  { value: "other", label: "其他" },
];

export type FolderRole = "inbox" | "sent" | "archive" | "junk" | "drafts" | "other";

export type OrganizeAction = "mark_read" | "archive" | "junk" | "star" | "unstar" | "move";

export const DRAFT_FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  quota_exceeded: "本小时发送配额已用尽",
  from_mismatch: "发件人与该连接已授权的地址不一致",
  smtp_not_configured: "该连接未配置 SMTP，无法发送",
  stub_mailbox: "示例邮箱不能发送",
  empty_body: "正文为空，未提交",
  leftover_placeholder: "仍有未替换的占位符，未提交",
  duplicate: "与短时间内已发送的邮件完全相同，未提交",
  claimed_attachment: "正文写了附件但没有附件，未提交",
  mailbox_forbidden: "你没有确认这只邮箱的权限",
  send_outcome_unknown: "上游投递结果未知，已锁定防重发，请先到已发送文件夹核对后再决定是否重新起草",
};

export type ServerHealthPayload = {
  ok: boolean;
  service: string;
  version: string;
  publicBase: string;
  mobileApiVersion: number;
};

export type SessionClientType = "web" | "mobile";
export type MobilePlatform = "ios" | "android" | "other";
export type SessionPlatform = MobilePlatform | "web";

export type MobileSessionInfo = {
  sessionId: string;
  clientType: SessionClientType;
  deviceName: string | null;
  platform: SessionPlatform;
  createdAt: string | null;
  lastSeenAt: number | null;
  expiresAt: number;
  current: boolean;
};

export type MobileSendSummary = {
  dryRun: boolean;
  hourlyLimit: number;
  hourlyUsed: number;
  hourlyRemaining: number;
};

export type DraftGateState =
  | { kind: "loading" }
  | { kind: "forbidden"; message?: string }
  | { kind: "error"; error: string; message: string }
  | {
      kind: "prepared";
      draftId: DraftId;
      confirmed: boolean;
      dryRunOnce: boolean;
      submitting: boolean;
      rejectReason?: RejectReason;
    }
  | { kind: "sending"; draftId: DraftId }
  | { kind: "send_unknown"; draftId: DraftId }
  | { kind: "sent"; draftId: DraftId; dryRun: boolean; sentMailboxId?: MailboxId }
  | { kind: "rejected"; draftId: DraftId; rejectReason: RejectReason | null }
  | { kind: "expired"; draftId: DraftId };

export function normalizeServerBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Server URL is required");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    const hasSchemeSep = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
    const looksLikeHostPort = /^[^/:?#]+:\d+(?:[/?#]|$)/.test(trimmed);
    if (hasSchemeSep || !looksLikeHostPort) {
      throw new Error("Server URL must use http or https");
    }
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Server URL must use http or https");
  }
  if (!parsed.hostname) {
    throw new Error("Server URL must include a hostname");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Server URL must not contain credentials");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}
