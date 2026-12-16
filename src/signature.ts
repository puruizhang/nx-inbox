export const MAX_SIGNATURE_LENGTH = 2000;

export type MailboxSignature = {
  text: string;
  enabled: boolean;
};

const INVALID_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const QUOTE_SEPARATOR_RE =
  /^-{2,}\s*(?:原邮件|原始邮件|转发原文|Original Message|Forwarded message)\s*-{2,}$/i;
const ENGLISH_ATTRIBUTION_RE = /^On\s+.+\bwrote[:：]$/i;
const CHINESE_ATTRIBUTION_RE = /^在.+写道[:：]$/;

export function normalizeSignatureText(raw: string): string {
  if (INVALID_CONTROL_CHAR_RE.test(raw)) {
    throw new Error("签名不能包含无效控制字符");
  }
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""));
  while (lines.length > 0 && lines[0] === "") {
    lines.shift();
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.join("\n");
}

export function validateSignatureInput(
  raw: unknown,
): { ok: true; text: string } | { ok: false; error: string; message: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "invalid_request", message: "签名必须是字符串" };
  }
  if (INVALID_CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: "invalid_request", message: "签名不能包含无效控制字符" };
  }
  const normalized = normalizeSignatureText(raw);
  if (normalized.length > MAX_SIGNATURE_LENGTH) {
    return {
      ok: false,
      error: "invalid_request",
      message: `签名长度不能超过 ${MAX_SIGNATURE_LENGTH} 个字符`,
    };
  }
  return { ok: true, text: normalized };
}

export function formatSignatureBlock(signatureText: string): string {
  const normalized = normalizeSignatureText(signatureText);
  if (!normalized) return "";
  const lines = normalized.split("\n");
  if (lines[0]?.trim() === "--") {
    lines[0] = "-- ";
    return lines.join("\n");
  }
  return `-- \n${normalized}`;
}

function isQuoteLine(line: string): boolean {
  return line.startsWith(">");
}

function isAttributionLine(line: string): boolean {
  const trimmed = line.trim();
  return ENGLISH_ATTRIBUTION_RE.test(trimmed) || CHINESE_ATTRIBUTION_RE.test(trimmed);
}

function hasFollowingQuoteLine(lines: string[], index: number): boolean {
  if (index + 1 < lines.length && isQuoteLine(lines[index + 1])) {
    return true;
  }
  return (
    index + 2 < lines.length &&
    lines[index + 1].trim() === "" &&
    isQuoteLine(lines[index + 2])
  );
}

function findTrailingQuoteBoundary(lines: string[]): number {
  let end = lines.length - 1;
  while (end >= 0 && lines[end].trim() === "") {
    end -= 1;
  }
  if (end < 0 || !isQuoteLine(lines[end])) {
    return -1;
  }
  let quoteStart = end;
  for (let i = end - 1; i >= 0; i -= 1) {
    if (isQuoteLine(lines[i])) {
      quoteStart = i;
      continue;
    }
    if (lines[i].trim() === "") {
      continue;
    }
    break;
  }
  const hasNonQuoteBefore = lines
    .slice(0, quoteStart)
    .some((line) => line.trim() !== "" && !isQuoteLine(line));
  return hasNonQuoteBefore ? quoteStart : -1;
}

export function splitReplyAndQuote(body: string): { replyBody: string; quoteTail: string } {
  const normalized = body.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  let boundary = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (QUOTE_SEPARATOR_RE.test(lines[i].trim())) {
      boundary = i;
      break;
    }
    if (isAttributionLine(lines[i]) && hasFollowingQuoteLine(lines, i)) {
      boundary = i;
      break;
    }
  }

  if (boundary === -1) {
    boundary = findTrailingQuoteBoundary(lines);
  }

  if (boundary === -1) {
    return {
      replyBody: normalized.replace(/\n+$/, ""),
      quoteTail: "",
    };
  }

  return {
    replyBody: lines.slice(0, boundary).join("\n").replace(/\n+$/, ""),
    quoteTail: lines.slice(boundary).join("\n"),
  };
}

function endsWithSignature(
  replyBody: string,
  normalizedSig: string,
  formattedBlock: string,
): boolean {
  const trimmed = replyBody.trimEnd();
  if (!trimmed) return false;
  const normalizedReply = trimmed
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n");
  for (const candidate of [formattedBlock, normalizedSig]) {
    if (
      trimmed === candidate ||
      trimmed.endsWith(`\n${candidate}`) ||
      normalizedReply === candidate ||
      normalizedReply.endsWith(`\n${candidate}`)
    ) {
      return true;
    }
  }
  return false;
}

export function applySignatureToDraftText(
  body: string,
  signature: MailboxSignature,
  options?: { includeSignature?: boolean },
): string {
  const shouldApply = options?.includeSignature ?? signature.enabled;
  if (!shouldApply || !body.trim()) {
    return body;
  }
  const normalizedSig = normalizeSignatureText(signature.text);
  if (!normalizedSig) {
    return body;
  }
  const { replyBody, quoteTail } = splitReplyAndQuote(body);
  const block = formatSignatureBlock(normalizedSig);
  if (endsWithSignature(replyBody, normalizedSig, block)) {
    return body;
  }
  if (quoteTail) {
    return replyBody.trim()
      ? `${replyBody.trimEnd()}\n\n${block}\n\n${quoteTail}`
      : `${block}\n\n${quoteTail}`;
  }
  return `${replyBody.trimEnd()}\n\n${block}`;
}
