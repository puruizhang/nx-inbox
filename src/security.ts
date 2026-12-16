import { chmodSync, existsSync } from "node:fs";
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP, type LookupFunction } from "node:net";
import { dirname } from "node:path";
import { isBlockedIpAddress, type DnsLookupFn } from "./webhook.js";

export const DEFAULT_MAX_JSON_BYTES = 1024 * 1024; // 1 MiB
export const DRAFT_MAX_JSON_BYTES = 32 * 1024 * 1024; // 32 MiB (covers 20 MB base64 attachments)

// Exact SHA-256 of the anti-FOUC color-scheme inline script in web/index.html
const THEME_BOOTSTRAP_SCRIPT_HASH = "'sha256-EVg967C7zpy9H/E/WSy8uY/miKre2lhUsJCukMZPul4='";

const CSP_HEADER_VALUE = [
  "default-src 'self'",
  `script-src 'self' ${THEME_BOOTSTRAP_SCRIPT_HASH}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "strict-origin-when-cross-origin");
  res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("cross-origin-opener-policy", "same-origin");
  res.setHeader("content-security-policy", CSP_HEADER_VALUE);
}

export class PayloadTooLargeError extends Error {
  readonly code = "payload_too_large";
  constructor(readonly maxBytes: number) {
    super(`请求体超过上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）`);
    this.name = "PayloadTooLargeError";
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_MAX_JSON_BYTES,
): Promise<Record<string, unknown>> {
  const headers = req.headers ?? {};
  const contentLength = Number(headers["content-length"] ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("request body must be an object");
  }
  return parsed as Record<string, unknown>;
}

export function isProxyTrusted(): boolean {
  return (process.env.NX_INBOX_TRUST_PROXY ?? "").trim().toLowerCase() === "true";
}

export function clientIp(req: IncomingMessage): string {
  if (isProxyTrusted()) {
    const headers = req.headers ?? {};
    const forwarded = headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.trim()) {
      return forwarded.split(",")[0].trim();
    }
    const realIp = headers["x-real-ip"];
    if (typeof realIp === "string" && realIp.trim()) {
      return realIp.trim();
    }
  }
  return req.socket?.remoteAddress ?? "unknown";
}

export function isCrossSiteMutation(req: IncomingMessage): boolean {
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  const headers = req.headers ?? {};
  const rawMobileSession = headers["x-nx-session"];
  const mobileSession = (
    Array.isArray(rawMobileSession)
      ? rawMobileSession.join(",")
      : typeof rawMobileSession === "string"
        ? rawMobileSession
        : ""
  ).trim();
  const rawFetchSite = headers["sec-fetch-site"];
  const fetchSite = (
    Array.isArray(rawFetchSite)
      ? rawFetchSite[0] ?? ""
      : typeof rawFetchSite === "string"
        ? rawFetchSite
        : ""
  )
    .trim()
    .toLowerCase();
  const origin = typeof headers.origin === "string" ? headers.origin.trim() : "";

  if (mobileSession && (fetchSite === "cross-site" || origin.length > 0)) {
    return true;
  }

  // Bearer-authenticated API calls are immune to cookie CSRF
  if (typeof headers.authorization === "string" && /^bearer\s+/i.test(headers.authorization.trim())) {
    return false;
  }
  // Only enforce when a session cookie is actually present
  const cookie = headers.cookie ?? "";
  if (!cookie.includes("nx_inbox_session=")) return false;

  if (fetchSite === "cross-site") return true;

  if (origin) {
    if (origin === "null") return true;
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const rawHost =
        (isProxyTrusted() &&
          typeof headers["x-forwarded-host"] === "string" &&
          headers["x-forwarded-host"].split(",")[0].trim()) ||
        (typeof headers.host === "string" && headers.host.trim()) ||
        "";
      if (rawHost && originHost !== rawHost.toLowerCase()) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

export class MailHostError extends Error {
  readonly definiteNotSent = true;
  constructor(
    readonly code: "invalid_host" | "private_address_blocked" | "dns_failed",
    message: string,
  ) {
    super(message);
    this.name = "MailHostError";
  }
}

const defaultLookup: DnsLookupFn = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

function isPrivateMailHostEnvEnabled(): boolean {
  return (process.env.NX_INBOX_ALLOW_PRIVATE_MAIL_HOSTS ?? "").trim().toLowerCase() === "true";
}

function isBlockedHostname(clean: string): boolean {
  return (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal")
  );
}

export function assertSafeMailHostLiteral(
  rawHost: string,
  options: { allowPrivate?: boolean } = {},
): string {
  const host = rawHost.trim();
  if (!host || host.length > 255 || /[\s/\\@\r\n\0]/.test(host)) {
    throw new MailHostError("invalid_host", "邮件服务器主机名格式无效");
  }
  const allowPrivate = options.allowPrivate ?? isPrivateMailHostEnvEnabled();
  if (allowPrivate) return host;
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (isBlockedHostname(clean)) {
    throw new MailHostError("private_address_blocked", "不允许连接本地或内网邮件主机");
  }
  if (isIP(clean) !== 0 && isBlockedIpAddress(clean)) {
    throw new MailHostError("private_address_blocked", "不允许连接回环、内网或保留地址");
  }
  return host;
}

export async function assertSafeMailHost(
  rawHost: string,
  options: { lookup?: DnsLookupFn; allowPrivate?: boolean } = {},
): Promise<string> {
  const host = rawHost.trim();
  if (!host || host.length > 255 || /[\s/\\@\r\n\0]/.test(host)) {
    throw new MailHostError("invalid_host", "邮件服务器主机名格式无效");
  }
  const allowPrivate = options.allowPrivate ?? isPrivateMailHostEnvEnabled();
  if (allowPrivate) return host;

  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (isBlockedHostname(clean)) {
    throw new MailHostError("private_address_blocked", "不允许连接本地或内网邮件主机");
  }

  if (isIP(clean) !== 0) {
    if (isBlockedIpAddress(clean)) {
      throw new MailHostError("private_address_blocked", "不允许连接回环、内网或保留地址");
    }
    return host;
  }

  // RFC 2606 reserved non-routable test domains (avoids false positives under local Fake-IP DNS)
  if (clean.endsWith(".invalid") || clean.endsWith(".test")) {
    return host;
  }

  const lookup = options.lookup ?? defaultLookup;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(clean);
  } catch {
    throw new MailHostError("dns_failed", "无法解析邮件服务器域名");
  }
  if (!records.length) {
    throw new MailHostError("dns_failed", "无法解析邮件服务器域名");
  }
  if (records.some((record) => isBlockedIpAddress(record.address))) {
    throw new MailHostError("private_address_blocked", "邮件主机解析到了受限的私有或本地地址");
  }
  return host;
}

export type ResolvedMailHost = {
  host: string;
  address: string;
  family: number;
  servername?: string;
};

export async function resolveSafeMailHost(
  rawHost: string,
  options: { lookup?: DnsLookupFn; allowPrivate?: boolean } = {},
): Promise<ResolvedMailHost> {
  const host = rawHost.trim();
  if (!host || host.length > 255 || /[\s/\\@\r\n\0]/.test(host)) {
    throw new MailHostError("invalid_host", "邮件服务器主机名格式无效");
  }
  const allowPrivate = options.allowPrivate ?? isPrivateMailHostEnvEnabled();
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  const ipVersion = isIP(clean);
  if (ipVersion !== 0) {
    if (!allowPrivate && isBlockedIpAddress(clean)) {
      throw new MailHostError("private_address_blocked", "不允许连接回环、内网或保留地址");
    }
    return { host, address: clean, family: ipVersion };
  }
  if (!allowPrivate && isBlockedHostname(clean)) {
    throw new MailHostError("private_address_blocked", "不允许连接本地或内网邮件主机");
  }
  const lookup = options.lookup ?? defaultLookup;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(clean);
  } catch {
    throw new MailHostError("dns_failed", "无法解析邮件服务器域名");
  }
  if (!records.length) {
    throw new MailHostError("dns_failed", "无法解析邮件服务器域名");
  }
  if (!allowPrivate && records.some((record) => isBlockedIpAddress(record.address))) {
    throw new MailHostError("private_address_blocked", "邮件主机解析到了受限的私有或本地地址");
  }
  const first = records[0];
  return {
    host,
    address: first.address,
    family: first.family,
    servername: host,
  };
}

export function createSafeDnsLookup(options: {
  lookup?: DnsLookupFn;
  allowPrivate?: boolean;
  respectMailHostEnv?: boolean;
} = {}): LookupFunction {
  const lookupFn = options.lookup ?? defaultLookup;
  return (hostname, lookupOptions, callback) => {
    const opts: LookupOptions =
      typeof lookupOptions === "number"
        ? { family: lookupOptions }
        : (lookupOptions ?? {});
    const allowPrivate =
      options.allowPrivate ??
      (options.respectMailHostEnv === true ? isPrivateMailHostEnvEnabled() : false);
    const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (!clean) {
      callback(new MailHostError("invalid_host", "邮件服务器主机名格式无效"), "", 4);
      return;
    }
    if (!allowPrivate && isBlockedHostname(clean)) {
      callback(new MailHostError("private_address_blocked", "不允许连接本地或内网邮件主机"), "", 4);
      return;
    }
    const ipVersion = isIP(clean);
    if (ipVersion !== 0) {
      if (!allowPrivate && isBlockedIpAddress(clean)) {
        callback(new MailHostError("private_address_blocked", "不允许连接回环、内网或保留地址"), "", 4);
        return;
      }
      if (opts.all) {
        callback(null, [{ address: clean, family: ipVersion }] as LookupAddress[]);
      } else {
        callback(null, clean, ipVersion);
      }
      return;
    }
    void lookupFn(clean)
      .then((records) => {
        if (!records.length) {
          const err = Object.assign(new MailHostError("dns_failed", "无法解析目标主机域名"), {
            code: "ENOTFOUND",
          });
          callback(err, "", 4);
          return;
        }
        if (!allowPrivate && records.some((record) => isBlockedIpAddress(record.address))) {
          callback(
            new MailHostError("private_address_blocked", "目标主机解析到了受限的私有或本地地址"),
            "",
            4,
          );
          return;
        }
        const family = typeof opts.family === "number" && (opts.family === 4 || opts.family === 6)
          ? opts.family
          : 0;
        const filtered = family ? records.filter((record) => record.family === family) : records;
        if (!filtered.length) {
          const err = Object.assign(new MailHostError("dns_failed", "无法解析目标主机域名"), {
            code: "ENOTFOUND",
          });
          callback(err, "", 4);
          return;
        }
        if (opts.all) {
          callback(
            null,
            filtered.map((record) => ({ address: record.address, family: record.family })),
          );
        } else {
          callback(null, filtered[0].address, filtered[0].family);
        }
      })
      .catch(() => {
        const err = Object.assign(new MailHostError("dns_failed", "无法解析目标主机域名"), {
          code: "ENOTFOUND",
        });
        callback(err, "", 4);
      });
  };
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  check(key: string, maxRequests: number, windowMs: number, now: number = Date.now()): {
    allowed: boolean;
    retryAfterSec: number;
  } {
    if ((process.env.NX_INBOX_DISABLE_RATE_LIMIT ?? "").trim().toLowerCase() === "true") {
      return { allowed: true, retryAfterSec: 0 };
    }
    const cutoff = now - windowMs;
    const recent = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      this.hits.set(key, recent);
      const retryAfterMs = Math.max(1000, recent[0] + windowMs - now);
      return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
    }
    recent.push(now);
    this.hits.set(key, recent);
    // Periodic cleanup to prevent unbounded memory growth under DDoS
    if (this.hits.size > 5000) {
      for (const [k, list] of this.hits) {
        if (!list.length || list[list.length - 1] <= cutoff) {
          this.hits.delete(k);
        }
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  clear(): void {
    this.hits.clear();
  }
}

export class CodeAttemptTracker {
  private readonly failures = new Map<string, number>();

  recordFailure(key: string, maxFailures: number = 5): boolean {
    const next = (this.failures.get(key) ?? 0) + 1;
    if (next >= maxFailures) {
      this.failures.delete(key);
      return true; // exhausted -> caller should revoke token
    }
    this.failures.set(key, next);
    return false;
  }

  clearKey(key: string): void {
    this.failures.delete(key);
  }

  clear(): void {
    this.failures.clear();
  }
}

export const authRateLimiter = new SlidingWindowRateLimiter();
export const codeAttemptTracker = new CodeAttemptTracker();

export function resetSecurityState(): void {
  authRateLimiter.clear();
  codeAttemptTracker.clear();
}

export function hardenDbFilePermissions(dbPath: string): void {
  if (!dbPath || dbPath === ":memory:") return;
  try {
    const dir = dirname(dbPath);
    if (existsSync(dir)) chmodSync(dir, 0o700);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    const target = `${dbPath}${suffix}`;
    try {
      if (existsSync(target)) chmodSync(target, 0o600);
    } catch {
      // Ignore permission errors on read-only mounts
    }
  }
}
