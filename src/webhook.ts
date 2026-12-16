import { createHmac, randomUUID } from "node:crypto";
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";

export const WEBHOOK_EVENTS = [
  "mail.received",
  "draft.rejected",
  "send.dry_run",
  "send.submitted",
  "send.failed",
] as const;

export type WebhookEventName = (typeof WEBHOOK_EVENTS)[number];
export type WebhookDeliveryEventName = WebhookEventName | "webhook.test";

export type OutboundWebhookEventName =
  | "draft.rejected"
  | "send.dry_run"
  | "send.submitted"
  | "send.failed";

export type WebhookEvent = {
  event: OutboundWebhookEventName;
  at: string;
  actor: string;
  draftId: string;
  mailboxId: string;
  reason?: string;
  providerMessageId?: string;
};

export type MailReceivedPayloadInput = {
  at: string;
  webhookId: string;
  mailboxId: string;
  connectionId: string;
  messageId: string;
  from: string;
  receivedAt: string;
  hasAttachments: boolean;
  subject?: string;
  text?: string;
  includeSubject?: boolean;
  includeText?: boolean;
};

export const MAX_WEBHOOK_TEXT_CHARS = 8192;

export function isWebhookEventName(value: unknown): value is WebhookEventName {
  return typeof value === "string" && (WEBHOOK_EVENTS as readonly string[]).includes(value);
}

export class WebhookUrlError extends Error {
  constructor(
    readonly code: "invalid_url" | "https_required" | "private_address_blocked" | "dns_failed",
    message: string,
  ) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: DnsLookupFn = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    value = ((value << 8) | num) >>> 0;
  }
  return value;
}

type Cidr4 = { base: number; mask: number };

function cidr4(notation: string): Cidr4 {
  const [address, prefixText] = notation.split("/");
  const base = ipv4ToInt(address);
  const prefix = Number(prefixText);
  if (base === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    throw new Error(`Invalid IPv4 CIDR: ${notation}`);
  }
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return { base: (base & mask) >>> 0, mask };
}

function inCidr4(ip: number, range: Cidr4): boolean {
  return ((ip & range.mask) >>> 0) === range.base;
}

const BLOCKED_IPV4_RANGES: readonly Cidr4[] = [
  cidr4("0.0.0.0/8"),
  cidr4("10.0.0.0/8"),
  cidr4("100.64.0.0/10"),
  cidr4("127.0.0.0/8"),
  cidr4("169.254.0.0/16"),
  cidr4("172.16.0.0/12"),
  cidr4("192.0.0.0/24"),
  cidr4("192.0.2.0/24"),
  cidr4("192.168.0.0/16"),
  cidr4("198.18.0.0/15"),
  cidr4("198.51.100.0/24"),
  cidr4("203.0.113.0/24"),
  cidr4("224.0.0.0/4"),
  cidr4("240.0.0.0/4"),
];

function expandIpv6(address: string): number[] | null {
  const clean = address.toLowerCase().split("%")[0];
  let normalized = clean;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes(".")) {
    const v4 = ipv4ToInt(normalized.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const nums: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

type Cidr6 = { base: bigint; mask: bigint };

const IPV6_ALL_ONES = (1n << 128n) - 1n;

function ipv6GroupsToBigInt(groups: readonly number[]): bigint {
  let value = 0n;
  for (const group of groups) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

function cidr6(notation: string): Cidr6 {
  const [address, prefixText] = notation.split("/");
  const groups = expandIpv6(address);
  const prefix = Number(prefixText);
  if (!groups || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
    throw new Error(`Invalid IPv6 CIDR: ${notation}`);
  }
  const shift = BigInt(128 - prefix);
  const mask = prefix === 0 ? 0n : (IPV6_ALL_ONES >> shift) << shift;
  return { base: ipv6GroupsToBigInt(groups) & mask, mask };
}

function inCidr6(ip: bigint, range: Cidr6): boolean {
  return (ip & range.mask) === range.base;
}

const BLOCKED_IPV6_RANGES: readonly Cidr6[] = [
  cidr6("::/128"),
  cidr6("::1/128"),
  cidr6("fc00::/7"),
  cidr6("fe80::/10"),
  cidr6("ff00::/8"),
  cidr6("2001:db8::/32"),
  cidr6("100::/64"),
];

const IPV4_EMBEDDED_IPV6_PREFIXES: readonly Cidr6[] = [
  cidr6("::ffff:0:0/96"),
  cidr6("::/96"),
  cidr6("64:ff9b::/96"),
];

export function isBlockedIpAddress(address: string): boolean {
  const clean = address.trim().replace(/^\[|\]$/g, "");
  const version = isIP(clean);
  if (version === 4) {
    const num = ipv4ToInt(clean);
    if (num === null) return true;
    return BLOCKED_IPV4_RANGES.some((range) => inCidr4(num, range));
  }
  if (version === 6) {
    const groups = expandIpv6(clean);
    if (!groups) return true;
    const ip = ipv6GroupsToBigInt(groups);
    if (BLOCKED_IPV6_RANGES.some((range) => inCidr6(ip, range))) return true;
    if (IPV4_EMBEDDED_IPV6_PREFIXES.some((prefix) => inCidr6(ip, prefix))) {
      const embeddedIpv4 = Number(ip & 0xffffffffn);
      return BLOCKED_IPV4_RANGES.some((range) => inCidr4(embeddedIpv4, range));
    }
    return false;
  }
  return true;
}

export type ResolvedWebhookUrl = {
  url: URL;
  addresses: Array<{ address: string; family: number }>;
};

export async function resolveSafeWebhookUrl(
  rawUrl: string,
  options: { lookup?: DnsLookupFn } = {},
): Promise<ResolvedWebhookUrl> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) {
    throw new WebhookUrlError("invalid_url", "Webhook 地址格式无效");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebhookUrlError("invalid_url", "Webhook 地址格式无效");
  }
  if (parsed.protocol !== "https:") {
    throw new WebhookUrlError("https_required", "Webhook 地址必须使用 https://");
  }
  if (parsed.username || parsed.password) {
    throw new WebhookUrlError("invalid_url", "Webhook 地址不允许内嵌账号密码");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new WebhookUrlError("private_address_blocked", "Webhook 仅允许公网地址，不能指向本机或内网");
  }
  const bareHost = hostname.replace(/^\[|\]$/g, "");
  const ipVersion = isIP(bareHost);
  if (ipVersion !== 0) {
    if (isBlockedIpAddress(bareHost)) {
      throw new WebhookUrlError("private_address_blocked", "Webhook 仅允许公网地址，不能指向本机或内网");
    }
    return { url: parsed, addresses: [{ address: bareHost, family: ipVersion }] };
  }
  const lookupFn = options.lookup ?? defaultLookup;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(bareHost);
  } catch {
    throw new WebhookUrlError("dns_failed", "无法解析 Webhook 域名");
  }
  if (!records.length) {
    throw new WebhookUrlError("dns_failed", "无法解析 Webhook 域名");
  }
  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw new WebhookUrlError("private_address_blocked", "Webhook 域名解析到私网或保留地址，已拦截");
    }
  }
  return { url: parsed, addresses: records };
}

export async function assertSafeWebhookUrl(
  rawUrl: string,
  options: { lookup?: DnsLookupFn } = {},
): Promise<URL> {
  return (await resolveSafeWebhookUrl(rawUrl, options)).url;
}

export function webhookConfig(): { url: string; secret: string } | null {
  const url = (process.env.WEBHOOK_URL ?? "").trim();
  const secret = (process.env.WEBHOOK_SECRET ?? "").trim();
  if (!url || !secret) return null;
  return { url, secret };
}

export function signWebhook(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function webhookBody(event: WebhookEvent): string {
  const payload: Record<string, string> = {
    event: event.event,
    at: event.at,
    actor: event.actor,
    draftId: event.draftId,
    mailboxId: event.mailboxId,
  };
  if (event.reason) payload.reason = event.reason;
  if (event.providerMessageId) payload.providerMessageId = event.providerMessageId;
  return JSON.stringify(payload);
}

export function buildMailReceivedPayload(input: MailReceivedPayloadInput): string {
  const payload: Record<string, unknown> = {
    event: "mail.received",
    at: input.at,
    webhookId: input.webhookId,
    mailboxId: input.mailboxId,
    connectionId: input.connectionId,
    messageId: input.messageId,
    from: input.from,
    receivedAt: input.receivedAt,
    hasAttachments: input.hasAttachments,
  };
  if (input.includeSubject) {
    payload.subject = input.subject ?? "";
  }
  if (input.includeText) {
    const raw = input.text ?? "";
    if (raw.length > MAX_WEBHOOK_TEXT_CHARS) {
      payload.text = raw.slice(0, MAX_WEBHOOK_TEXT_CHARS);
      payload.textTruncated = true;
    } else {
      payload.text = raw;
      payload.textTruncated = false;
    }
  }
  return JSON.stringify(payload);
}

export function buildWebhookTestPayload(webhookId: string, at: string): string {
  return JSON.stringify({
    event: "webhook.test",
    at,
    webhookId,
    message: "Nx Inbox webhook test delivery",
  });
}

export type DeliveryResult = {
  ok: boolean;
  deliveryId: string;
  httpStatus: number | null;
  attempts: number;
  durationMs: number;
  errorCode: string | null;
};

export type DeliverOptions = {
  fetchImpl?: typeof fetch;
  lookup?: DnsLookupFn;
  retryDelaysMs?: number[];
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  skipUrlValidation?: boolean;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function pinnedLookup(addresses: Array<{ address: string; family: number }>): LookupFunction {
  return (_hostname, lookupOptions, callback) => {
    const opts: LookupOptions =
      typeof lookupOptions === "number"
        ? { family: lookupOptions }
        : (lookupOptions ?? {});
    const family = typeof opts.family === "number" && (opts.family === 4 || opts.family === 6)
      ? opts.family
      : 0;
    const filtered = family ? addresses.filter((record) => record.family === family) : addresses;
    if (!filtered.length) {
      callback(Object.assign(new Error("no matching resolved address"), { code: "ENOTFOUND" }), "", 4);
      return;
    }
    if (opts.all) {
      callback(
        null,
        filtered.map((record) => ({ address: record.address, family: record.family })) as LookupAddress[],
      );
    } else {
      callback(null, filtered[0].address, filtered[0].family);
    }
  };
}

export function postPinnedWebhook(
  url: URL,
  addresses: Array<{ address: string; family: number }>,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const bareHost = url.hostname.replace(/^\[|\]$/g, "");
    const req = httpsRequest(
      {
        protocol: url.protocol,
        hostname: bareHost,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          ...headers,
          host: url.host,
          "content-length": String(Buffer.byteLength(body, "utf8")),
        },
        ...(isIP(bareHost) === 0 ? { servername: bareHost } : {}),
        lookup: pinnedLookup(addresses),
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0 });
      },
    );
    req.on("error", (err) => reject(err));
    req.end(body, "utf8");
  });
}

export async function deliverSignedWebhook(
  target: { url: string; secret: string },
  event: WebhookDeliveryEventName,
  body: string,
  options: DeliverOptions = {},
): Promise<DeliveryResult> {
  const startedAt = Date.now();
  const deliveryId = `whd_${randomUUID()}`;
  const now = options.now ?? (() => new Date());
  const customFetch = options.fetchImpl;
  const retryDelays = options.retryDelaysMs ?? [0, 5000, 20000];
  const timeoutMs = options.timeoutMs ?? 8000;
  const sleep = options.sleep ?? defaultSleep;

  let attempts = 0;
  let lastStatus: number | null = null;
  let lastError: string | null = null;

  for (let index = 0; index < retryDelays.length; index++) {
    const waitMs = retryDelays[index];
    if (waitMs > 0) await sleep(waitMs);
    attempts += 1;

    let resolved: ResolvedWebhookUrl | null = null;
    if (!options.skipUrlValidation) {
      try {
        resolved = await resolveSafeWebhookUrl(target.url, { lookup: options.lookup });
      } catch (error) {
        lastError = error instanceof WebhookUrlError ? error.code : "invalid_url";
        return {
          ok: false,
          deliveryId,
          httpStatus: null,
          attempts,
          durationMs: Date.now() - startedAt,
          errorCode: lastError,
        };
      }
    }

    const timestamp = String(Math.floor(now().getTime() / 1000));
    const signature = signWebhook(target.secret, timestamp, body);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-nx-inbox-event": event,
      "x-nx-inbox-delivery": deliveryId,
      "x-nx-inbox-timestamp": timestamp,
      "x-nx-inbox-signature": `v1=${signature}`,
    };
    try {
      const response =
        !customFetch && resolved
          ? await postPinnedWebhook(resolved.url, resolved.addresses, headers, body, timeoutMs)
          : await (customFetch ?? fetch)(target.url, {
              method: "POST",
              redirect: "manual",
              headers,
              body,
              signal: AbortSignal.timeout(timeoutMs),
            });
      lastStatus = response.status;
      if (response.status >= 200 && response.status < 300) {
        return {
          ok: true,
          deliveryId,
          httpStatus: response.status,
          attempts,
          durationMs: Date.now() - startedAt,
          errorCode: null,
        };
      }
      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          deliveryId,
          httpStatus: response.status,
          attempts,
          durationMs: Date.now() - startedAt,
          errorCode: "redirect_blocked",
        };
      }
      const retryable = response.status === 429 || response.status >= 500;
      lastError = `http_${response.status}`;
      if (!retryable) {
        return {
          ok: false,
          deliveryId,
          httpStatus: response.status,
          attempts,
          durationMs: Date.now() - startedAt,
          errorCode: lastError,
        };
      }
    } catch (error) {
      lastStatus = null;
      lastError =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
          ? "timeout"
          : "network_error";
    }
  }

  return {
    ok: false,
    deliveryId,
    httpStatus: lastStatus,
    attempts,
    durationMs: Date.now() - startedAt,
    errorCode: lastError ?? "delivery_failed",
  };
}

export async function emitWebhook(
  event: WebhookEvent,
  fetchImpl?: typeof fetch,
  options: { lookup?: DnsLookupFn } = {},
): Promise<void> {
  const config = webhookConfig();
  if (!config) return;
  const allowPrivate =
    (process.env.NX_INBOX_ALLOW_PRIVATE_WEBHOOKS ?? "").trim().toLowerCase() === "true";
  let resolved: ResolvedWebhookUrl | null = null;
  if (!allowPrivate) {
    try {
      resolved = await resolveSafeWebhookUrl(config.url, { lookup: options.lookup });
    } catch {
      return;
    }
  }
  const body = webhookBody(event);
  const timestamp = String(Math.floor(Date.parse(event.at) / 1000) || Math.floor(Date.now() / 1000));
  const signature = signWebhook(config.secret, timestamp, body);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-nx-inbox-timestamp": timestamp,
    "x-nx-inbox-signature": `v1=${signature}`,
  };
  try {
    if (!fetchImpl && resolved) {
      await postPinnedWebhook(resolved.url, resolved.addresses, headers, body, 3000);
      return;
    }
    await (fetchImpl ?? fetch)(config.url, {
      method: "POST",
      redirect: "manual",
      headers,
      body,
      signal: AbortSignal.timeout(3000),
    });
  } catch {
  }
}
