const ALLOWED = new Set([
  "a",
  "p",
  "br",
  "div",
  "span",
  "b",
  "strong",
  "i",
  "em",
  "u",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "code",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "thead",
  "tbody",
  "tr",
  "td",
  "th",
  "hr",
  "img",
]);

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function safeUrl(value: string): string | null {
  const trimmed = value.trim();
  if (/[\u0000-\u001f]/.test(trimmed)) return null;
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) return trimmed;
  return null;
}

function safeAttrs(tag: string, raw: string): string {
  const attrs: string[] = [];
  const pattern =
    /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  for (const match of raw.matchAll(pattern)) {
    const name = match[1].toLowerCase();
    const value = (match[3] ?? match[4] ?? match[5] ?? "").replace(/&amp;/gi, "&");
    if (name.startsWith("on") || name === "style" || name === "srcset") continue;
    if (tag === "a" && name === "href") {
      const href = safeUrl(value);
      if (href) attrs.push(`href="${escapeAttr(href)}"`);
    } else if (tag === "img" && name === "src") {
      const src = safeUrl(value);
      if (src && !src.toLowerCase().startsWith("mailto:"))
        attrs.push(`src="${escapeAttr(src)}"`);
    } else if (tag === "img" && name === "alt") {
      attrs.push(`alt="${escapeAttr(value.slice(0, 200))}"`);
    } else if ((tag === "td" || tag === "th") && (name === "colspan" || name === "rowspan")) {
      const span = Number.parseInt(value.trim(), 10);
      if (Number.isInteger(span) && span >= 1 && span <= 20 && String(span) === value.trim()) {
        attrs.push(`${name}="${span}"`);
      }
    }
  }
  if (tag === "a" && attrs.some((item) => item.startsWith("href=")))
    attrs.push('rel="noopener noreferrer"');
  return attrs.length ? ` ${attrs.join(" ")}` : "";
}

function escapeText(value: string): string {
  return value.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function sanitizeTag(token: string): string {
  const match = token.match(
    /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^<>]*?)\s*(\/?)>$/,
  );
  if (!match) return escapeText(token);
  const [, closing, rawName, rawAttrs] = match;
  const name = rawName.toLowerCase();
  if (!ALLOWED.has(name)) return "";
  if (closing) return `</${name}>`;
  return `<${name}${safeAttrs(name, rawAttrs)}>`;
}

function stripTagTokens(input: string): string {
  return input.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^<>]*>/g,
    (token: string, name: string) => ALLOWED.has(name.toLowerCase()) ? token : "");
}

function sanitizePass(input: string): string {
  const tags = /<[^>]*>/g;
  let output = "";
  let position = 0;
  for (const match of input.matchAll(tags)) {
    const index = match.index ?? 0;
    output += escapeText(input.slice(position, index));
    output += sanitizeTag(match[0]);
    position = index + match[0].length;
  }
  return output + escapeText(input.slice(position));
}

export type UnsanitizedHtml = string & { readonly __htmlState: "unsanitized" };
export type SanitizedHtml = string & { readonly __htmlState: "sanitized" };

export function unsanitizedHtml(raw: string): UnsanitizedHtml {
  return raw as UnsanitizedHtml;
}

export function sanitizeHtml(input: string): SanitizedHtml {
  let html = input;
  const dangerousElements =
    /<\s*(script|style|iframe|object|embed|form|meta|link|base|svg|math|noscript|template|textarea|title|xmp|applet|marquee)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
  for (let iteration = 0; iteration < 8; iteration++) {
    const previous = html;
    html = html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(dangerousElements, "");
    html = stripTagTokens(html);
    if (html === previous) break;
  }
  return sanitizePass(html) as SanitizedHtml;
}

export function htmlToText(input: string): string {
  const withBreaks = sanitizeHtml(input)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h1|h2|h3|h4|h5|h6|tr|li|blockquote|pre)>/gi, "\n");
  const stripped = withBreaks.replace(/<[^>]+>/g, "");
  return stripped
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
