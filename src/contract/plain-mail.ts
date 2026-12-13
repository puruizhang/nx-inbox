export type PlainSegment =
  | { type: "text"; text: string }
  | { type: "link"; text: string; href: string };

export type PlainBlock = {
  kind: "body" | "quote" | "signature";
  lines: PlainSegment[][];
};

const URL_RE = /https?:\/\/[^\s<>()[\]"']+/g;

export function splitLinks(line: string): PlainSegment[] {
  const segments: PlainSegment[] = [];
  let cursor = 0;
  for (const match of line.matchAll(URL_RE)) {
    const index = match.index ?? 0;
    let url = match[0];
    while (/[.,;:!?)]$/.test(url) && !url.endsWith("()")) url = url.slice(0, -1);
    if (index > cursor) segments.push({ type: "text", text: line.slice(cursor, index) });
    segments.push({ type: "link", text: url, href: url });
    cursor = index + url.length;
  }
  if (cursor < line.length) segments.push({ type: "text", text: line.slice(cursor) });
  return segments.length ? segments : [{ type: "text", text: "" }];
}

export function parsePlainBlocks(rawText: string): PlainBlock[] {
  const raw = rawText.replace(/\r\n?/g, "\n");
  if (!raw.trim()) return [];
  const rawLines = raw.split("\n");
  const blocks: PlainBlock[] = [];
  let inSignature = false;
  let blankStreak = 0;

  const pushLine = (kind: PlainBlock["kind"], line: string) => {
    const prev = blocks[blocks.length - 1];
    const parsed = splitLinks(line);
    if (prev && prev.kind === kind) prev.lines.push(parsed);
    else blocks.push({ kind, lines: [parsed] });
  };

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!inSignature && (rawLine === "-- " || trimmed === "--")) {
      inSignature = true;
      blankStreak = 0;
      continue;
    }
    if (inSignature) {
      if (!trimmed) {
        blankStreak += 1;
        if (blankStreak > 1) continue;
      } else {
        blankStreak = 0;
      }
      pushLine("signature", rawLine);
      continue;
    }
    if (/^\s*>/.test(rawLine)) {
      blankStreak = 0;
      pushLine("quote", rawLine.replace(/^\s*>\s?/, ""));
      continue;
    }
    if (!trimmed) {
      blankStreak += 1;
      if (blankStreak > 1) continue;
      if (blocks.length && blocks[blocks.length - 1].kind === "body") pushLine("body", "");
      continue;
    }
    blankStreak = 0;
    pushLine("body", rawLine);
  }
  for (const block of blocks) {
    while (block.lines.length > 1 && block.lines[block.lines.length - 1].every((seg) => !seg.text)) {
      block.lines.pop();
    }
  }
  return blocks;
}
