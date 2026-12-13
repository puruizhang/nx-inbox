import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildSandboxedMailHtml,
  canDownloadAttachment,
  isAllowedExternalUrl,
  validateDraftAttachments,
} from "../mail/mail-utils.ts";
import { computeCodeChallenge, generateCodeVerifier } from "../auth/pkce.ts";

test("buildSandboxedMailHtml includes strict CSP blocking scripts and remote images", () => {
  const lightHtml = buildSandboxedMailHtml('<p>Hello <a href="https://example.com">link</a></p>', false);
  const darkHtml = buildSandboxedMailHtml("<p>Dark body</p>", true);

  const expectedCsp =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:;" />';
  assert.ok(lightHtml.includes(expectedCsp));
  assert.ok(darkHtml.includes(expectedCsp));
  assert.ok(!lightHtml.includes("script-src"));
  assert.ok(!lightHtml.includes("img-src http"));
  assert.ok(!lightHtml.includes("img-src *"));
  assert.ok(lightHtml.includes("#0f766e"));
  assert.ok(darkHtml.includes("#2dd4bf"));
  assert.ok(lightHtml.includes('<p>Hello <a href="https://example.com">link</a></p>'));
});

test("isAllowedExternalUrl permits only http(s) URLs and blocks unsafe schemes", () => {
  assert.equal(isAllowedExternalUrl("https://example.com/path?a=1"), true);
  assert.equal(isAllowedExternalUrl("http://localhost:3000/test"), true);
  assert.equal(isAllowedExternalUrl("  https://nx-inbox.invalid/ok  "), true);

  assert.equal(isAllowedExternalUrl("javascript:alert(1)"), false);
  assert.equal(isAllowedExternalUrl("JAVASCRIPT:alert(1)"), false);
  assert.equal(isAllowedExternalUrl("data:text/html,<script>alert(1)</script>"), false);
  assert.equal(isAllowedExternalUrl("file:///etc/passwd"), false);
  assert.equal(isAllowedExternalUrl("vbscript:msgbox(1)"), false);
  assert.equal(isAllowedExternalUrl("mailto:user@example.com"), false);
  assert.equal(isAllowedExternalUrl("about:blank"), false);
  assert.equal(isAllowedExternalUrl(""), false);
});

test("canDownloadAttachment blocks infected scans and >10 MB files", () => {
  assert.deepEqual(
    canDownloadAttachment({
      size: 1024,
      downloadable: true,
      scan: { status: "infected" },
    }),
    { allowed: false, reason: "扫描发现威胁，禁止下载" },
  );

  assert.deepEqual(
    canDownloadAttachment({
      size: 10 * 1024 * 1024 + 1,
      downloadable: true,
      scan: { status: "clean" },
    }),
    { allowed: false, reason: "超过 10 MB 上限，不提供下载" },
  );

  assert.deepEqual(
    canDownloadAttachment({
      size: 512,
      downloadable: false,
      scan: { status: "clean" },
    }),
    { allowed: false, reason: "超过 10 MB 上限，不提供下载" },
  );

  assert.deepEqual(
    canDownloadAttachment({
      size: 10 * 1024 * 1024,
      downloadable: true,
      scan: { status: "clean" },
    }),
    { allowed: true },
  );

  assert.deepEqual(
    canDownloadAttachment({
      size: 2048,
      scan: { status: "unavailable" },
    }),
    { allowed: true },
  );
});

test("validateDraftAttachments enforces 10 files, 10 MB per file, and 20 MB total limits", () => {
  const tenValid = Array.from({ length: 10 }, (_, i) => ({
    name: `file_${i}.txt`,
    size: 1024,
  }));
  assert.deepEqual(validateDraftAttachments(tenValid), { ok: true });

  const elevenFiles = Array.from({ length: 11 }, (_, i) => ({
    name: `file_${i}.txt`,
    size: 100,
  }));
  const tooMany = validateDraftAttachments(elevenFiles);
  assert.equal(tooMany.ok, false);

  const singleTooBig = validateDraftAttachments([
    { name: "huge.zip", size: 10 * 1024 * 1024 + 1 },
  ]);
  assert.equal(singleTooBig.ok, false);

  const totalTooBig = validateDraftAttachments([
    { name: "part1.bin", size: 10 * 1024 * 1024 },
    { name: "part2.bin", size: 10 * 1024 * 1024 },
    { name: "part3.bin", size: 1 },
  ]);
  assert.equal(totalTooBig.ok, false);

  const exactTwentyMb = validateDraftAttachments([
    { name: "part1.bin", size: 10 * 1024 * 1024 },
    { name: "part2.bin", size: 10 * 1024 * 1024 },
  ]);
  assert.deepEqual(exactTwentyMb, { ok: true });
});

test("computeCodeChallenge matches official RFC 7636 Appendix B test vector and Node SHA-256", () => {
  // Official RFC 7636 Appendix B vector
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
  assert.equal(computeCodeChallenge(verifier), expected);

  const generated = generateCodeVerifier();
  assert.match(generated, /^[A-Za-z0-9_-]{43,128}$/);
  const nodeExpected = createHash("sha256").update(generated).digest("base64url");
  assert.equal(computeCodeChallenge(generated), nodeExpected);
});
