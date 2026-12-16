import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { sanitizeHtml } from "./html-mail.js";
import {
  CodeAttemptTracker,
  MailHostError,
  PayloadTooLargeError,
  SlidingWindowRateLimiter,
  applySecurityHeaders,
  assertSafeMailHost,
  clientIp,
  createSafeDnsLookup,
  isCrossSiteMutation,
  readJsonBody,
  resolveSafeMailHost,
} from "./security.js";

test("assertSafeMailHost blocks localhost, private IPs, metadata IPs, and DNS rebinding to private IPs", async () => {
  for (const blocked of [
    "localhost",
    "mail.localhost",
    "imap.local",
    "db.internal",
    "127.0.0.1",
    "169.254.169.254",
    "10.0.0.5",
    "192.168.1.10",
    "172.16.0.1",
    "::1",
    "[::ffff:127.0.0.1]",
  ]) {
    await assert.rejects(
      () => assertSafeMailHost(blocked),
      (err: unknown) => err instanceof MailHostError && err.code === "private_address_blocked",
      `expected ${blocked} to be blocked`,
    );
  }

  await assert.rejects(
    () =>
      assertSafeMailHost("evil-rebind.example", {
        lookup: async () => [{ address: "10.20.30.40", family: 4 }],
      }),
    (err: unknown) => err instanceof MailHostError && err.code === "private_address_blocked",
  );

  const ok = await assertSafeMailHost("imap.public.example", {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(ok, "imap.public.example");

  const allowedPrivate = await assertSafeMailHost("10.0.0.5", { allowPrivate: true });
  assert.equal(allowedPrivate, "10.0.0.5");

  await assert.rejects(
    () =>
      assertSafeMailHost("unresolvable.example", {
        lookup: async () => {
          throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        },
      }),
    (err: unknown) => err instanceof MailHostError && (err as { code: string }).code === "dns_failed",
  );

  await assert.rejects(
    () =>
      assertSafeMailHost("empty-dns.example", {
        lookup: async () => [],
      }),
    (err: unknown) => err instanceof MailHostError && (err as { code: string }).code === "dns_failed",
  );
});

test("resolveSafeMailHost and createSafeDnsLookup pin public IPs and block DNS rebinding at socket time", async () => {
  const resolved = await resolveSafeMailHost("mail.public.example", {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.deepEqual(resolved, {
    host: "mail.public.example",
    address: "93.184.216.34",
    family: 4,
    servername: "mail.public.example",
  });

  await assert.rejects(
    () =>
      resolveSafeMailHost("mail.test", {
        lookup: async () => {
          throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        },
      }),
    (err: unknown) =>
      err instanceof MailHostError &&
      err.code === "dns_failed" &&
      err.definiteNotSent === true,
  );

  let attempt = 0;
  const rebindingLookup = createSafeDnsLookup({
    lookup: async () => {
      attempt += 1;
      if (attempt === 1) return [{ address: "93.184.216.34", family: 4 }];
      return [{ address: "169.254.169.254", family: 4 }];
    },
  });

  const first = await new Promise<{ address: string; family: number }>((resolve, reject) => {
    rebindingLookup("rebind.example", {}, (err, address, family) => {
      if (err) reject(err);
      else resolve({ address: String(address), family: Number(family) });
    });
  });
  assert.deepEqual(first, { address: "93.184.216.34", family: 4 });

  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        rebindingLookup("rebind.example", { all: true }, (err, addresses) => {
          if (err) reject(err);
          else resolve(addresses);
        });
      }),
    (err: unknown) =>
      err instanceof MailHostError &&
      err.code === "private_address_blocked" &&
      err.definiteNotSent === true,
  );
});

test("readJsonBody rejects oversized payloads with PayloadTooLargeError", async () => {
  const big = JSON.stringify({ data: "a".repeat(2048) });
  const req = Readable.from([Buffer.from(big)]) as unknown as IncomingMessage;
  req.headers = { "content-length": String(Buffer.byteLength(big)) };
  await assert.rejects(
    () => readJsonBody(req, 512),
    (err: unknown) => err instanceof PayloadTooLargeError && err.code === "payload_too_large",
  );

  const streamReq = Readable.from([Buffer.from(big)]) as unknown as IncomingMessage;
  streamReq.headers = {};
  await assert.rejects(
    () => readJsonBody(streamReq, 512),
    (err: unknown) => err instanceof PayloadTooLargeError && err.code === "payload_too_large",
  );
});

test("isCrossSiteMutation blocks cross-site cookie writes and allows same-origin or Bearer calls", () => {
  const crossSiteOrigin = {
    method: "POST",
    headers: {
      cookie: "nx_inbox_session=abc",
      host: "inbox.example.com",
      origin: "https://evil.example.net",
    },
  } as unknown as IncomingMessage;
  assert.equal(isCrossSiteMutation(crossSiteOrigin), true);

  const crossSiteFetch = {
    method: "DELETE",
    headers: {
      cookie: "nx_inbox_session=abc",
      host: "inbox.example.com",
      "sec-fetch-site": "cross-site",
    },
  } as unknown as IncomingMessage;
  assert.equal(isCrossSiteMutation(crossSiteFetch), true);

  const sameOrigin = {
    method: "POST",
    headers: {
      cookie: "nx_inbox_session=abc",
      host: "inbox.example.com",
      origin: "https://inbox.example.com",
      "sec-fetch-site": "same-origin",
    },
  } as unknown as IncomingMessage;
  assert.equal(isCrossSiteMutation(sameOrigin), false);

  const bearerCall = {
    method: "POST",
    headers: {
      authorization: "Bearer nxi_test",
      cookie: "nx_inbox_session=abc",
      origin: "https://evil.example.net",
    },
  } as unknown as IncomingMessage;
  assert.equal(isCrossSiteMutation(bearerCall), false);
});

test("SlidingWindowRateLimiter and CodeAttemptTracker enforce brute-force limits", () => {
  const limiter = new SlidingWindowRateLimiter();
  const base = 1_700_000_000_000;
  assert.equal(limiter.check("k", 2, 10_000, base).allowed, true);
  assert.equal(limiter.check("k", 2, 10_000, base + 1000).allowed, true);
  const blocked = limiter.check("k", 2, 10_000, base + 2000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 8);
  assert.equal(limiter.check("k", 2, 10_000, base + 11_000).allowed, true);

  const tracker = new CodeAttemptTracker();
  for (let i = 0; i < 4; i++) {
    assert.equal(tracker.recordFailure("reset:u1", 5), false);
  }
  assert.equal(tracker.recordFailure("reset:u1", 5), true);
});

test("applySecurityHeaders sets CSP, frame denial, nosniff, and referrer policy", () => {
  const headers = new Map<string, string>();
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
  } as unknown as ServerResponse;
  applySecurityHeaders(res);
  assert.equal(headers.get("x-frame-options"), "DENY");
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  assert.match(headers.get("content-security-policy") ?? "", /script-src 'self' 'sha256-/);
  assert.match(headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
});

test("sanitizeHtml strips mXSS-prone containers while keeping safe markup", () => {
  const dirty = '<template><img src=x onerror=alert(1)></template><noscript><script>alert(2)</script></noscript><p>Hi</p><img src="https://cdn.example.com/a.png" alt="pic">';
  const clean = sanitizeHtml(dirty);
  assert.doesNotMatch(clean, /<script|onerror|<template|<noscript/i);
  assert.match(clean, /<p>Hi<\/p>/);
  assert.match(clean, /<img src="https:\/\/cdn\.example\.com\/a\.png" alt="pic">/);
});

test("clientIp ignores spoofed proxy headers unless NX_INBOX_TRUST_PROXY=true", () => {
  const prev = process.env.NX_INBOX_TRUST_PROXY;
  try {
    delete process.env.NX_INBOX_TRUST_PROXY;
    const req = {
      headers: {
        "x-forwarded-for": "203.0.113.9, 10.0.0.1",
        "x-real-ip": "203.0.113.10",
      },
      socket: { remoteAddress: "198.51.100.7" },
    } as unknown as IncomingMessage;
    assert.equal(clientIp(req), "198.51.100.7");

    process.env.NX_INBOX_TRUST_PROXY = "true";
    assert.equal(clientIp(req), "203.0.113.9");
  } finally {
    if (prev === undefined) delete process.env.NX_INBOX_TRUST_PROXY;
    else process.env.NX_INBOX_TRUST_PROXY = prev;
  }
});

test("isCrossSiteMutation ignores x-forwarded-host unless NX_INBOX_TRUST_PROXY=true", () => {
  const prev = process.env.NX_INBOX_TRUST_PROXY;
  try {
    delete process.env.NX_INBOX_TRUST_PROXY;
    const spoofed = {
      method: "POST",
      headers: {
        cookie: "nx_inbox_session=abc",
        host: "inbox.example.com",
        "x-forwarded-host": "evil.example.net",
        origin: "https://evil.example.net",
      },
    } as unknown as IncomingMessage;
    assert.equal(isCrossSiteMutation(spoofed), true);

    const trusted = {
      method: "POST",
      headers: {
        cookie: "nx_inbox_session=abc",
        host: "127.0.0.1:8000",
        "x-forwarded-host": "inbox.example.com",
        origin: "https://inbox.example.com",
      },
    } as unknown as IncomingMessage;
    assert.equal(isCrossSiteMutation(trusted), true);

    process.env.NX_INBOX_TRUST_PROXY = "true";
    assert.equal(isCrossSiteMutation(trusted), false);
  } finally {
    if (prev === undefined) delete process.env.NX_INBOX_TRUST_PROXY;
    else process.env.NX_INBOX_TRUST_PROXY = prev;
  }
});
