import type { FolderRole } from "@contract/index";
import { getSecureRandomBytes, type SecureRandomDeps } from "../auth/pkce";

declare const require: ((id: string) => unknown) | undefined;

export const MAX_DRAFT_ATTACHMENTS = 10;
export const ATTACHMENT_BYTE_LIMIT = 10 * 1024 * 1024;
export const ATTACHMENT_TOTAL_LIMIT = 20 * 1024 * 1024;

export const FOLDER_ORDER: readonly FolderRole[] = [
  "inbox",
  "sent",
  "drafts",
  "archive",
  "junk",
  "other",
];

const STRICT_MAIL_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";

export function buildSandboxedMailHtml(rawHtml: string, isDark: boolean): string {
  const bg = isDark ? "#111b20" : "#ffffff";
  const ink = isDark ? "#e6f0f2" : "#0c1a1e";
  const muted = isDark ? "#93a8b1" : "#4b5e69";
  const accent = isDark ? "#2dd4bf" : "#0f766e";
  const border = isDark ? "#1d2e36" : "#dce7e5";
  const subtle = isDark ? "#152228" : "#f5f9f8";

  const sanitizedBody = (rawHtml ?? "").replace(/<meta\b[^>]*>/gi, "");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${STRICT_MAIL_CSP}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=2.0" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background-color: ${bg};
    color: ${ink};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    font-size: 15px;
    line-height: 1.65;
    -webkit-text-size-adjust: 100%;
    word-wrap: break-word;
    overflow-wrap: anywhere;
  }
  body {
    padding: 14px 16px 24px;
  }
  p, ul, ol, blockquote, pre, table {
    margin-top: 0;
    margin-bottom: 12px;
  }
  h1, h2, h3, h4, h5, h6 {
    color: ${ink};
    line-height: 1.35;
    margin: 14px 0 8px;
  }
  a {
    color: ${accent};
    text-decoration: underline;
    word-break: break-all;
  }
  img {
    max-width: 100%;
    height: auto;
    border-radius: 8px;
  }
  blockquote {
    margin-left: 0;
    margin-right: 0;
    padding: 8px 12px;
    border-left: 3px solid ${accent};
    background-color: ${subtle};
    color: ${muted};
    border-radius: 0 8px 8px 0;
  }
  pre, code {
    font-family: Menlo, Monaco, Consolas, monospace;
    font-size: 13px;
    background-color: ${subtle};
    border-radius: 6px;
  }
  pre {
    padding: 10px 12px;
    white-space: pre-wrap;
    overflow-x: auto;
    border: 1px solid ${border};
  }
  code {
    padding: 1px 5px;
  }
  table {
    width: 100%;
    max-width: 100%;
    border-collapse: collapse;
    display: block;
    overflow-x: auto;
  }
  th, td {
    border: 1px solid ${border};
    padding: 6px 8px;
    text-align: left;
    vertical-align: top;
  }
  hr {
    border: 0;
    border-top: 1px solid ${border};
    margin: 16px 0;
  }
</style>
</head>
<body>${sanitizedBody}</body>
</html>`;
}

export function isAllowedExternalUrl(url: string): boolean {
  const trimmed = (url ?? "").trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function validateDraftAttachments(
  files: Array<{ name: string; size: number }>,
): { ok: true } | { ok: false; message: string } {
  if (files.length > MAX_DRAFT_ATTACHMENTS) {
    return {
      ok: false,
      message: `附件数量不能超过 ${MAX_DRAFT_ATTACHMENTS} 个`,
    };
  }
  let total = 0;
  for (const file of files) {
    if (!Number.isFinite(file.size) || file.size < 0) {
      return {
        ok: false,
        message: `附件「${file.name || "未命名"}」大小无效`,
      };
    }
    if (file.size > ATTACHMENT_BYTE_LIMIT) {
      return {
        ok: false,
        message: `附件「${file.name || "未命名"}」超过 10 MB 上限`,
      };
    }
    total += file.size;
    if (total > ATTACHMENT_TOTAL_LIMIT) {
      return {
        ok: false,
        message: "附件合计超过 20 MB 上限",
      };
    }
  }
  return { ok: true };
}

export function canDownloadAttachment(att: {
  size: number;
  downloadable?: boolean;
  scan?: { status: string };
}): { allowed: boolean; reason?: string } {
  if (att.scan?.status === "infected") {
    return { allowed: false, reason: "扫描发现威胁，禁止下载" };
  }
  if (att.downloadable === false || att.size > ATTACHMENT_BYTE_LIMIT) {
    return { allowed: false, reason: "超过 10 MB 上限，不提供下载" };
  }
  return { allowed: true };
}

export function resolveFolderLabel(box: { folderRole?: FolderRole | string; displayName: string }): string {
  const names: Record<string, string> = {
    inbox: "收件箱",
    sent: "已发送",
    drafts: "草稿",
    archive: "归档",
    junk: "垃圾箱",
  };
  return (box.folderRole && names[box.folderRole]) || box.displayName || "收件箱";
}

export function sortFoldersByRole<T extends { folderRole?: string; displayName: string }>(boxes: T[]): T[] {
  return [...boxes].sort((a, b) => {
    const left = FOLDER_ORDER.indexOf((a.folderRole as FolderRole) ?? "other");
    const right = FOLDER_ORDER.indexOf((b.folderRole as FolderRole) ?? "other");
    const rankDiff = (left < 0 ? 99 : left) - (right < 0 ? 99 : right);
    if (rankDiff !== 0) return rankDiff;
    return a.displayName.localeCompare(b.displayName, "zh-CN");
  });
}

export function protocolLabel(provider: string, tenant?: string): string {
  const normalized = provider.toLowerCase();
  if (normalized === "imap") return "IMAP";
  if (normalized === "outlook" || normalized === "microsoft") {
    return tenant === "consumers" ? "Outlook.com" : "Microsoft 365";
  }
  if (normalized === "gmail" || normalized === "google") return "Gmail";
  return provider || "邮箱";
}

export function connectionStatusLabel(status: string, enabled?: boolean): string {
  if (enabled === false || status === "disabled") return "已停用";
  if (status === "error") return "连接失败";
  if (status === "needs_reauth") return "需要重新授权";
  if (status === "stub") return "示例邮箱";
  if (status === "connected") return "已连接";
  return status || "未知";
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "0 B";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export function formatSmartTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const now = new Date();
  const hhmm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return `今天 ${hhmm}`;
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${hhmm}`;
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hhmm}`;
}

export function formatFullTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

export function parseSender(raw: string): { name: string; email: string; initial: string } {
  const trimmed = (raw ?? "").trim();
  const match = trimmed.match(/^(.*?)\s*<([^<>]+)>$/);
  const name = match ? match[1].trim().replace(/^["']|["']$/g, "") : "";
  const email = match ? match[2].trim() : trimmed;
  const label = name || email || "?";
  const initial = Array.from(label)[0]?.toUpperCase() || "?";
  return { name, email, initial };
}

export function friendlyMailLabel(label: string): string {
  const map: Record<string, string> = {
    inbox: "收件箱",
    sent: "已发送",
    "sent messages": "已发送",
    drafts: "草稿",
    archive: "归档",
    junk: "垃圾箱",
    spam: "垃圾箱",
    trash: "已删除",
  };
  return map[label.trim().toLowerCase()] ?? label;
}

export function fileExtensionBadge(name: string): {
  label: string;
  tone: "rose" | "emerald" | "sky" | "violet" | "amber" | "slate";
} {
  const ext = name.includes(".")
    ? (name.split(".").pop()?.trim().toUpperCase().slice(0, 4) ?? "FILE")
    : "FILE";
  if (ext === "PDF") return { label: ext, tone: "rose" };
  if (["XLS", "XLSX", "CSV"].includes(ext)) return { label: ext, tone: "emerald" };
  if (["DOC", "DOCX", "TXT", "MD"].includes(ext)) return { label: ext, tone: "sky" };
  if (["PNG", "JPG", "JPEG", "GIF", "WEBP", "SVG"].includes(ext)) return { label: ext, tone: "violet" };
  if (["ZIP", "RAR", "7Z", "TAR", "GZ"].includes(ext)) return { label: ext, tone: "amber" };
  return { label: ext || "FILE", tone: "slate" };
}

export function parseAddressList(raw: string): string[] {
  return raw
    .split(/[;,，；\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function createIdempotencyKey(deps?: SecureRandomDeps): string {
  const cryptoObj =
    deps && "cryptoObj" in deps
      ? deps.cryptoObj
      : (globalThis.crypto as SecureRandomDeps["cryptoObj"] | undefined);
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  const bytes = getSecureRandomBytes(16, deps);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface AttachmentFsLike {
  cacheDirectory?: string | null;
  documentDirectory?: string | null;
  readDirectoryAsync?: (dirUri: string) => Promise<string[]>;
  deleteAsync?: (fileUri: string, options?: { idempotent?: boolean }) => Promise<void>;
}

function resolveFileSystem(): AttachmentFsLike | null {
  if (typeof require !== "function") return null;
  try {
    return require("expo-file-system") as AttachmentFsLike;
  } catch {
    return null;
  }
}

export async function purgeCachedAttachments(fsOverride?: AttachmentFsLike): Promise<number> {
  const fs = fsOverride ?? resolveFileSystem();
  if (!fs || typeof fs.readDirectoryAsync !== "function" || typeof fs.deleteAsync !== "function") {
    return 0;
  }
  const dirs = [
    ...new Set([fs.cacheDirectory, fs.documentDirectory].filter((d): d is string => Boolean(d))),
  ];
  let deleted = 0;
  for (const rawDir of dirs) {
    const dir = rawDir.endsWith("/") ? rawDir : `${rawDir}/`;
    try {
      const entries = await fs.readDirectoryAsync(dir);
      for (const entry of entries) {
        if (!entry.startsWith("nx_att_")) continue;
        try {
          await fs.deleteAsync(`${dir}${entry}`, { idempotent: true });
          deleted += 1;
        } catch {
        }
      }
    } catch {
    }
  }
  return deleted;
}
