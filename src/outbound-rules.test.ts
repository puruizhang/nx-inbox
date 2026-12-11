import assert from "node:assert/strict";
import { test } from "node:test";
import { attachmentClaimCode, contentRuleCode } from "./outbound-rules.js";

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
