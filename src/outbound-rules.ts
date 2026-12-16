import { splitReplyAndQuote } from "./signature.js";

export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

const PLACEHOLDER = /\{[A-Za-z_][A-Za-z0-9_]*\}/;

export const OUTBOUND_RULE_MESSAGES = {
  empty_body: "正文为空，未提交",
  leftover_placeholder: "仍有未替换的占位符，未提交",
  duplicate: "与 10 分钟内已发送的邮件完全相同，未提交",
  claimed_attachment: "正文写了附件但没有附件，未提交",
} as const;

export type OutboundRuleCode = keyof typeof OUTBOUND_RULE_MESSAGES;

export function freshDraftBody(text: string): string {
  const { replyBody } = splitReplyAndQuote(text);
  const sigMatch = /(?:^|\n)-- (?:\n|$)/.exec(replyBody);
  return (sigMatch ? replyBody.slice(0, sigMatch.index) : replyBody).trimEnd();
}

export function contentRuleCode(input: {
  subject: string;
  text: string;
}): OutboundRuleCode | null {
  if (!input.text.trim()) return "empty_body";
  const body = freshDraftBody(input.text);
  if (PLACEHOLDER.test(input.subject) || PLACEHOLDER.test(body))
    return "leftover_placeholder";
  return null;
}

function mentionsAttachment(value: string): boolean {
  const stripped = value.replace(
    /没有附件|无附件|不含附件|不带附件|without an attachment|no attachment/gi,
    "",
  );
  return /附件|attachment|attached|enclosed/i.test(stripped);
}

export function attachmentClaimCode(input: {
  subject: string;
  text: string;
  attachmentCount: number;
}): "claimed_attachment" | null {
  if (input.attachmentCount > 0) return null;
  const body = freshDraftBody(input.text);
  if (mentionsAttachment(input.subject) || mentionsAttachment(body))
    return "claimed_attachment";
  return null;
}
