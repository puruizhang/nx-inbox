import assert from "node:assert/strict";
import { test } from "node:test";
import { htmlToText, sanitizeHtml } from "./html-mail.js";

test("sanitized html drops scripts, event handlers and unsafe urls", () => {
  const clean = sanitizeHtml(
    '<p>你好</p><script>alert(1)</script><a href="javascript:alert(1)" onclick="alert(2)">点</a><a href="https://example.com">链接</a>',
  );
  assert.equal(clean.includes("script"), false);
  assert.equal(clean.includes("javascript:"), false);
  assert.equal(clean.includes("onclick"), false);
  assert.match(clean, /<p>你好<\/p>/);
  assert.match(clean, /href="https:\/\/example.com"/);
  assert.match(clean, /rel="noopener noreferrer"/);
});

test("plain text is derived from html without leaving tags", () => {
  assert.equal(htmlToText("<p>你好<b>世界</b></p><script>nope</script>"), "你好世界");
  assert.equal(htmlToText("1 < 2 > 0"), "1 < 2 > 0");
  assert.equal(sanitizeHtml("value < hello >"), "value &lt; hello &gt;");
});

test("nested tag拼合载荷无法重建危险标签或属性", () => {
  const payloads = [
    '<<x>img src=x onerror=alert(document.domain)>',
    '<<x>script>alert(1)<</x>/script>',
    '<<x>a href="javascript:alert(1)">click</a>',
    '<<x>svg onload=alert(1)>',
    '<scr<script>ipt>alert(1)</scr</script>ipt>',
    `${"<".repeat(12)}x>${"x>".repeat(11)}img src=x onerror=alert(1)>`,
    '<a href="&#106;avascript:alert(1)">click</a>',
    '<a href="&amp;#106;avascript:alert(1)">click</a>',
    '<img src="&#x6a;avascript:alert(1)" onerror="alert(1)">',
  ];

  for (const payload of payloads) {
    const clean = sanitizeHtml(payload);
    assert.doesNotMatch(clean, /<\s*(script|svg)\b/i);
    assert.doesNotMatch(clean, /<[^>]*\bon(?:error|load)\s*=/i);
    assert.doesNotMatch(clean, /(?:href|src)\s*=\s*["']?javascript:/i);
    assert.doesNotMatch(clean, /(?:href|src)\s*=\s*["']?&/i);
  }
});

test("allowed attributes escape ampersands exactly once through tag convergence", () => {
  for (const amp of ["&", "&amp;"]) {
    for (const prefix of ["", "<<x>script>alert(1)<</x>/script>"]) {
      const clean = sanitizeHtml(`${prefix}<a href="https://example.com/search?a=1${amp}b=2${amp}c=3">link</a><img src="http://example.com/image?a=1${amp}b=2" alt="A ${amp} B">`);
      assert.equal(clean, '<a href="https://example.com/search?a=1&amp;b=2&amp;c=3" rel="noopener noreferrer">link</a><img src="http://example.com/image?a=1&amp;b=2" alt="A &amp; B">');
      assert.equal(sanitizeHtml(clean), clean);
    }
  }
  assert.equal(sanitizeHtml('<a href="https:example.com">link</a>'), "<a>link</a>");
  assert.equal(sanitizeHtml('<a href="mailto:a@example.com?subject=A&amp;body=B">mail</a>'), '<a href="mailto:a@example.com?subject=A&amp;body=B" rel="noopener noreferrer">mail</a>');
});

test("sanitized html preserves safe numeric table spans and rejects invalid values", () => {
  const clean = sanitizeHtml(
    '<table><tr><th colspan="2" rowspan="1" style="color:red">标题</th></tr><tr><td colspan="99" rowspan="abc">内容</td></tr></table>',
  );
  assert.equal(clean, '<table><tr><th colspan="2" rowspan="1">标题</th></tr><tr><td>内容</td></tr></table>');
});
