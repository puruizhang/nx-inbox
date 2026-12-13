import { normalizeServerBaseUrl } from "@contract/index";

export const PLACEHOLDER_RE = /\{[A-Za-z_][A-Za-z0-9_]*\}/g;

export interface RecipientTag {
  raw: string;
  address: string;
  domain: string;
  isExternal: boolean;
}

export function isPrivateLanHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower.endsWith(".local") ||
    lower.endsWith(".ts.net") ||
    lower.endsWith(".lan") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  const ipv4 = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  return false;
}

export function buildProbeCandidates(
  rawUrl: string,
  allowInsecureLan: boolean,
): { normalizedInput: string; candidates: string[]; hostname: string; isHttp: boolean } {
  const trimmed = rawUrl.trim();
  const explicitHttp = /^http:\/\//i.test(trimmed);
  let normalized = normalizeServerBaseUrl(trimmed);

  // If user typed a private LAN host without scheme, prefer https unless LAN http is enabled and fallback requested.
  const parsed = new URL(normalized);
  if (explicitHttp) {
    if (!isPrivateLanHostname(parsed.hostname)) {
      throw new Error("公网服务器仅允许使用 HTTPS 加密连接");
    }
    if (!allowInsecureLan) {
      throw new Error("局域网 HTTP 连接需先勾选风险确认开关");
    }
  } else if (!/^https?:\/\//i.test(trimmed) && allowInsecureLan && isPrivateLanHostname(parsed.hostname)) {
    // Allow explicit HTTPS first, or if user didn't pass scheme and enabled LAN HTTP we keep normalized (https) first
    // and caller may try http fallback if explicitly enabled.
  }

  const hasScheme = /^https?:\/\//i.test(trimmed);
  const hasSubpath = parsed.pathname !== "" && parsed.pathname !== "/";
  const bases: string[] = [normalized];
  if (!hasScheme && allowInsecureLan && isPrivateLanHostname(parsed.hostname) && parsed.protocol === "https:") {
    bases.push(`http://${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`);
  }
  const candidates: string[] = [];
  for (const base of bases) {
    const u = new URL(base);
    if (hasSubpath) {
      candidates.push(base);
    } else {
      candidates.push(u.origin, `${u.origin}/nx-inbox`);
    }
  }

  return {
    normalizedInput: normalized,
    candidates,
    hostname: parsed.hostname,
    isHttp: parsed.protocol === "http:",
  };
}

export function parseServerDateOffsetMs(dateHeader: string | null, nowMs = Date.now()): number {
  if (!dateHeader) return 0;
  const parsed = Date.parse(dateHeader);
  if (!Number.isFinite(parsed)) return 0;
  return parsed - nowMs;
}

export function computeRemainingMs(
  expiresAtIso: string,
  clockOffsetMs: number,
  nowMs = Date.now(),
): number {
  const expiresMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresMs)) return 0;
  const calibratedNow = nowMs + clockOffsetMs;
  return Math.max(0, expiresMs - calibratedNow);
}

export function formatCountdownMmSs(remainingMs: number): string {
  const totalSec = Math.max(0, Math.floor(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function extractEmailAddress(raw: string): string {
  const bracket = raw.match(/<([^<>\s]+@[^<>\s]+)>/);
  const candidate = (bracket ? bracket[1] : raw).trim().toLowerCase();
  const match = candidate.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  return match ? match[0].toLowerCase() : candidate;
}

export function extractEmailDomain(raw: string): string {
  const email = extractEmailAddress(raw);
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase() : "";
}

export function classifyRecipients(recipients: string[], senderAddress: string): RecipientTag[] {
  const senderDomain = extractEmailDomain(senderAddress);
  return recipients
    .map((item) => item.trim())
    .filter(Boolean)
    .map((raw) => {
      const address = extractEmailAddress(raw);
      const domain = extractEmailDomain(raw);
      const isExternal = Boolean(senderDomain && domain && domain !== senderDomain);
      return { raw, address, domain, isExternal };
    });
}

export function splitPlaceholderSegments(
  text: string,
): Array<{ text: string; isPlaceholder: boolean }> {
  if (!text) return [];
  const out: Array<{ text: string; isPlaceholder: boolean }> = [];
  let cursor = 0;
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      out.push({ text: text.slice(cursor, idx), isPlaceholder: false });
    }
    out.push({ text: match[0], isPlaceholder: true });
    cursor = idx + match[0].length;
  }
  if (cursor < text.length) {
    out.push({ text: text.slice(cursor), isPlaceholder: false });
  }
  return out;
}

export interface ParsedPairingPayload {
  serverBaseUrl: string;
  hostLabel: string;
  subpathLabel: string;
  code: string;
  isHttp: boolean;
  isPrivateLan: boolean;
}

export function parsePairingUri(rawUri: string): ParsedPairingPayload {
  const trimmed = rawUri.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("二维码内容不是有效的配对链接");
  }
  if (url.protocol !== "nxinbox:" || url.hostname !== "pair") {
    throw new Error("非 Nx Inbox 配对二维码");
  }
  const serverRaw = url.searchParams.get("server") ?? "";
  const code = (url.searchParams.get("code") ?? "").trim();
  if (!serverRaw || !code) {
    throw new Error("配对二维码缺少服务器地址或配对码");
  }
  const normalizedServer = normalizeServerBaseUrl(serverRaw);
  const parsedServer = new URL(normalizedServer);
  const subpath = parsedServer.pathname === "/" ? "/" : parsedServer.pathname;
  return {
    serverBaseUrl: normalizedServer,
    hostLabel: parsedServer.host,
    subpathLabel: subpath || "/",
    code,
    isHttp: parsedServer.protocol === "http:",
    isPrivateLan: isPrivateLanHostname(parsedServer.hostname),
  };
}
