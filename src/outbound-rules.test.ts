import assert from "node:assert/strict";
import { test } from "node:test";
import { attachmentClaimCode, contentRuleCode, freshDraftBody } from "./outbound-rules.js";

test("empty and whitespace-only bodies are rejected before other content rules", () => {
  assert.equal(contentRuleCode({ subject: "有主题", text: "" }), "empty_body");
  assert.equal(contentRuleCode({ subject: "有主题", text: " \n\t" }), "empty_body");
  assert.equal(contentRuleCode({ subject: "{name}", text: "  " }), "empty_body");
});

test("leftover ascii placeholders in subject or body are rejected", () => {
  assert.equal(
    contentRuleCode({ subject: "你好", text: "你好 {name}" }),
    "leftover_placeholder",
  );
  assert.equal(
    contentRuleCode({ subject: "致 {first_name}", text: "正文已经写好" }),
    "leftover_placeholder",
  );
  assert.equal(
    contentRuleCode({ subject: "你好", text: "Hello {{name}}" }),
    "leftover_placeholder",
  );
});

test("a body that mentions an attachment is blocked only when none is attached", () => {
  assert.equal(
    attachmentClaimCode({ subject: "资料", text: "请看附件，详情见邮件。", attachmentCount: 0 }),
    "claimed_attachment",
  );
  assert.equal(
    attachmentClaimCode({
      subject: "资料",
      text: "请看附件，详情见邮件。",
      attachmentCount: 1,
    }),
    null,
  );
  assert.equal(
    attachmentClaimCode({ subject: "说明", text: "这封邮件没有附件。", attachmentCount: 0 }),
    null,
  );
});

test("ordinary prose and the attachment-claim case are not content-rule violations", () => {
  assert.equal(contentRuleCode({ subject: "季度汇报", text: "请查收正文。" }), null);
  assert.equal(
    contentRuleCode({ subject: "资料", text: "请看附件，详情见邮件。" }),
    null,
  );
  assert.equal(contentRuleCode({ subject: "称呼", text: "你好 {姓名}" }), null);
  assert.equal(contentRuleCode({ subject: "代码", text: "使用 { name } 占位" }), null);
  assert.equal(contentRuleCode({ subject: "序号", text: "步骤 {1}" }), null);
});

test("quoted reply tails and standard signatures do not trigger placeholder or attachment false positives", () => {
  const replyWithSigAndQuote = [
    "收到，周五前发出。",
    "",
    "-- ",
    "Alice | Ops",
    "如需查看附件或 {template} 请联系我。",
    "",
    "----- 原邮件 -----",
    "发件人: bob@example.test",
    "请看附件，模板变量 {owner}。",
  ].join("\n");
  assert.equal(freshDraftBody(replyWithSigAndQuote), "收到，周五前发出。");
  assert.equal(contentRuleCode({ subject: "Re: 周报", text: replyWithSigAndQuote }), null);
  assert.equal(
    attachmentClaimCode({ subject: "Re: 周报", text: replyWithSigAndQuote, attachmentCount: 0 }),
    null,
  );

  const enQuoteReply = [
    "Thanks, looks good.",
    "",
    "On Mon, Dec 14, 2026 at 9:00 AM Bob <bob@example.test> wrote:",
    "> Please see the attached {report}.",
  ].join("\n");
  assert.equal(contentRuleCode({ subject: "Re: Status", text: enQuoteReply }), null);
  assert.equal(
    attachmentClaimCode({ subject: "Re: Status", text: enQuoteReply, attachmentCount: 0 }),
    null,
  );

  const sigOnlyPrefix = "-- \nAlice\nPlease find attached {doc}";
  assert.equal(freshDraftBody(sigOnlyPrefix), "");
  assert.equal(contentRuleCode({ subject: "Notes", text: sigOnlyPrefix }), null);
  assert.equal(attachmentClaimCode({ subject: "Notes", text: sigOnlyPrefix, attachmentCount: 0 }), null);

  // Fresh body above signature and quote still triggers rules
  assert.equal(
    contentRuleCode({
      subject: "Re: Notes",
      text: "Hi {name}\n\n-- \nAlice\n\n----- 原邮件 -----\nOld",
    }),
    "leftover_placeholder",
  );
  assert.equal(
    attachmentClaimCode({
      subject: "Re: Notes",
      text: "请看附件。\n\n-- \nAlice\n\n> Old body",
      attachmentCount: 0,
    }),
    "claimed_attachment",
  );
  // Inline " -- " is not stripped as a signature separator
  assert.equal(
    attachmentClaimCode({
      subject: "Notes",
      text: "Please review -- attached is the summary.",
      attachmentCount: 0,
    }),
    "claimed_attachment",
  );
});
