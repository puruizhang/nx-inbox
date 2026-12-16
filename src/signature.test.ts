import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applySignatureToDraftText,
  formatSignatureBlock,
  MAX_SIGNATURE_LENGTH,
  normalizeSignatureText,
  splitReplyAndQuote,
  validateSignatureInput,
} from "./signature.js";

test("normalizeSignatureText normalizes line endings, trims line tails, and strips outer blank lines", () => {
  const input = "\r\n  \r\n  Best regards,  \r\n\tAlice\t \n\n  Engineering  \r\n\t\r\n";
  assert.equal(normalizeSignatureText(input), "  Best regards,\n\tAlice\n\n  Engineering");
  assert.equal(normalizeSignatureText("   \r\n\t "), "");
});

test("normalizeSignatureText and validateSignatureInput reject invalid control characters and oversized signatures", () => {
  assert.throws(() => normalizeSignatureText("Alice\x00Bob"));
  assert.throws(() => normalizeSignatureText("Alice\x07Bob"));
  assert.throws(() => normalizeSignatureText("Alice\x1fBob"));
  assert.throws(() => normalizeSignatureText("Alice\x7fBob"));

  assert.equal(validateSignatureInput(null).ok, false);
  assert.equal(validateSignatureInput(123).ok, false);
  assert.equal(validateSignatureInput({ text: "Alice" }).ok, false);

  for (const bad of ["a\x00b", "a\x01b", "a\x0bb", "a\x0cb", "a\x1fb", "a\x7fb"]) {
    const res = validateSignatureInput(bad);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error, "invalid_request");
  }

  const okWithTab = validateSignatureInput("Team\tA\r\nAlice");
  assert.deepEqual(okWithTab, { ok: true, text: "Team\tA\nAlice" });

  const exactMax = validateSignatureInput(`\n\n${"x".repeat(MAX_SIGNATURE_LENGTH)}   \n`);
  assert.deepEqual(exactMax, { ok: true, text: "x".repeat(MAX_SIGNATURE_LENGTH) });

  const tooLong = validateSignatureInput("x".repeat(MAX_SIGNATURE_LENGTH + 1));
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) assert.equal(tooLong.error, "invalid_request");
});

test("formatSignatureBlock prepends standard separator unless already present", () => {
  assert.equal(formatSignatureBlock("Best,\nAlice"), "-- \nBest,\nAlice");
  assert.equal(formatSignatureBlock("--\nAlice"), "-- \nAlice");
  assert.equal(formatSignatureBlock("-- \nAlice"), "-- \nAlice");
  assert.equal(formatSignatureBlock("  --  \nAlice"), "-- \nAlice");
});

test("applySignatureToDraftText appends signature to new messages and respects toggles", () => {
  const sig = { text: "Best regards,\nAlice", enabled: true };
  assert.equal(
    applySignatureToDraftText("Hello team,\nPlease review.", sig),
    "Hello team,\nPlease review.\n\n-- \nBest regards,\nAlice",
  );
  assert.equal(
    applySignatureToDraftText("Hello team.", sig, { includeSignature: false }),
    "Hello team.",
  );
  assert.equal(
    applySignatureToDraftText("Hello team.", { text: "Best,\nAlice", enabled: false }),
    "Hello team.",
  );
  assert.equal(
    applySignatureToDraftText(
      "Hello team.",
      { text: "Best,\nAlice", enabled: false },
      { includeSignature: true },
    ),
    "Hello team.\n\n-- \nBest,\nAlice",
  );
  assert.equal(
    applySignatureToDraftText("Hello team.", { text: "   \n ", enabled: true }),
    "Hello team.",
  );
  assert.equal(applySignatureToDraftText("   ", sig), "   ");
});

test("applySignatureToDraftText places signature above Nx Inbox and standard quote boundaries", () => {
  const sig = { text: "Alice\nProduct", enabled: true };

  const nxReply = "已收到，明天处理。\n\n----- 原邮件 -----\n发件人: bob@example.test\n原正文";
  assert.equal(
    applySignatureToDraftText(nxReply, sig),
    "已收到，明天处理。\n\n-- \nAlice\nProduct\n\n----- 原邮件 -----\n发件人: bob@example.test\n原正文",
  );

  const emptyReplyAboveQuote = "\n\n----- 原邮件 -----\n发件人: bob@example.test\n原正文";
  assert.equal(
    applySignatureToDraftText(emptyReplyAboveQuote, sig),
    "-- \nAlice\nProduct\n\n----- 原邮件 -----\n发件人: bob@example.test\n原正文",
  );

  const forwardBody = "请查收转发内容。\n\n----- 转发原文 -----\n主题: 周报";
  assert.equal(
    applySignatureToDraftText(forwardBody, sig),
    "请查收转发内容。\n\n-- \nAlice\nProduct\n\n----- 转发原文 -----\n主题: 周报",
  );

  const enReply = "Sounds good.\n\nOn Mon, Dec 14, 2026 at 9:00 AM Bob <bob@example.test> wrote:\n\n> Can we meet?";
  assert.equal(
    applySignatureToDraftText(enReply, sig),
    "Sounds good.\n\n-- \nAlice\nProduct\n\nOn Mon, Dec 14, 2026 at 9:00 AM Bob <bob@example.test> wrote:\n\n> Can we meet?",
  );

  const zhReply = "同意该方案。\r\n\r\n在 2026年12月14日 09:00，Bob 写道：\r\n> 请确认方案。";
  assert.equal(
    applySignatureToDraftText(zhReply, sig),
    "同意该方案。\n\n-- \nAlice\nProduct\n\n在 2026年12月14日 09:00，Bob 写道：\n> 请确认方案。",
  );

  const trailingQuote = "Thanks for sending.\n\n> Line 1\n\n> Line 2";
  assert.equal(
    applySignatureToDraftText(trailingQuote, sig),
    "Thanks for sending.\n\n-- \nAlice\nProduct\n\n> Line 1\n\n> Line 2",
  );
});

test("splitReplyAndQuote avoids false splits on non-quote text and inline replies", () => {
  const falseAttribution = "On Monday I wrote:\nPlease find the report below.";
  assert.deepEqual(splitReplyAndQuote(falseAttribution), {
    replyBody: falseAttribution,
    quoteTail: "",
  });

  const inlineReply = "> Question 1\nMy answer 1\n\n> Question 2\nMy answer 2";
  assert.deepEqual(splitReplyAndQuote(inlineReply), {
    replyBody: inlineReply,
    quoteTail: "",
  });

  const quoteOnly = "> Only quoted text\n> Second line";
  assert.deepEqual(splitReplyAndQuote(quoteOnly), {
    replyBody: quoteOnly,
    quoteTail: "",
  });
});

test("applySignatureToDraftText is idempotent and avoids false-positive word matches", () => {
  const sig = { text: "Alice", enabled: true };
  const once = applySignatureToDraftText("Hi team,", sig);
  assert.equal(once, "Hi team,\n\n-- \nAlice");
  assert.equal(applySignatureToDraftText(once, sig), once);
  assert.equal(applySignatureToDraftText("Hi team,\n\n--\nAlice", sig), "Hi team,\n\n--\nAlice");
  assert.equal(applySignatureToDraftText("Hi team,\n\nAlice", sig), "Hi team,\n\nAlice");
  assert.equal(
    applySignatureToDraftText("Hi Alice", sig),
    "Hi Alice\n\n-- \nAlice",
  );

  const replyWithSig = "Done.\n\n-- \nAlice\n\n----- 原邮件 -----\nOriginal";
  assert.equal(applySignatureToDraftText(replyWithSig, sig), replyWithSig);

  const dashedSig = { text: "-- \nAlice", enabled: true };
  const dashedOnce = applySignatureToDraftText("Done.", dashedSig);
  assert.equal(dashedOnce, "Done.\n\n-- \nAlice");
  assert.equal(applySignatureToDraftText(dashedOnce, dashedSig), dashedOnce);
});
