import addressparser from "nodemailer/lib/addressparser/index.js";

export const TOKEN_PROFILES = ["readonly", "draft", "organize"] as const;
export type TokenProfile = (typeof TOKEN_PROFILES)[number];

export const MEMBER_ROLES = ["member", "approver", "admin"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const MAILBOX_LEVELS = ["none", "read", "draft", "organize", "confirm"] as const;
export type MailboxLevel = (typeof MAILBOX_LEVELS)[number];

export const REJECT_REASON_CODES = [
  "wrong_recipient",
  "wrong_content",
  "not_needed",
  "policy",
  "other",
] as const;
export type RejectReasonCode = (typeof REJECT_REASON_CODES)[number];

const LEVEL_RANK: Record<MailboxLevel, number> = {
  none: 0,
  read: 1,
  draft: 2,
  organize: 3,
  confirm: 4,
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isTokenProfile(value: unknown): value is TokenProfile {
  return typeof value === "string" && (TOKEN_PROFILES as readonly string[]).includes(value);
}

export function isMemberRole(value: unknown): value is MemberRole {
  return typeof value === "string" && (MEMBER_ROLES as readonly string[]).includes(value);
}

export function isMailboxLevel(value: unknown): value is MailboxLevel {
  return typeof value === "string" && (MAILBOX_LEVELS as readonly string[]).includes(value);
}

export function isRejectReason(value: unknown): value is RejectReasonCode {
  return typeof value === "string" && (REJECT_REASON_CODES as readonly string[]).includes(value);
}

export function scopesForProfile(profile: TokenProfile): Array<"read" | "draft" | "organize"> {
  if (profile === "readonly") return ["read"];
  if (profile === "draft") return ["read", "draft"];
  return ["read", "draft", "organize"];
}

export function profileNeedsLevel(profile: TokenProfile): MailboxLevel {
  if (profile === "readonly") return "read";
  if (profile === "draft") return "draft";
  return "organize";
}

export function levelAllows(actual: MailboxLevel, needed: MailboxLevel): boolean {
  return LEVEL_RANK[actual] >= LEVEL_RANK[needed];
}

export function normalizeEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  return EMAIL.test(email) ? email : null;
}

export function parseEmailList(value: unknown): string[] | null {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,;]+/)
      : null;
  if (!raw) return null;
  const emails: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim() === "") continue;
    const email = normalizeEmail(item);
    if (!email) return null;
    if (!emails.includes(email)) emails.push(email);
  }
  return emails;
}

export type AllowlistPolicy =
  | { enabled: false }
  | { enabled: true; addresses: readonly string[] };

function allowlistAddress(recipient: string): string | null {
  if (/[\r\n\0]/.test(recipient)) return null;
  const trimmed = recipient.trim();
  if (!trimmed) return null;
  const parsed = addressparser(trimmed);
  if (parsed.length !== 1 || !("address" in parsed[0]) || !parsed[0].address) return null;
  const rawAddress = parsed[0].address.trim();
  const display = trimmed.match(/^(?:"(?:[^"\\]|\\.)*"|[^<>";,]*)\s*<([^<>]+)>$/);
  if (trimmed !== rawAddress && display?.[1].trim() !== rawAddress) return null;
  return normalizeEmail(rawAddress);
}

export function allowlistRejection(
  recipients: string[],
  policy?: AllowlistPolicy,
): "recipient_not_allowlisted" | null {
  if (!policy || !policy.enabled) return null;
  const allowed = new Set(policy.addresses.map((item) => item.trim().toLowerCase()));
  for (const recipient of recipients) {
    const address = allowlistAddress(recipient);
    if (!address || !allowed.has(address)) return "recipient_not_allowlisted";
  }
  return null;
}
