export type LlmReviewSettings = {
  active: boolean;
  requested: boolean;
  missing: string[];
};

export function llmReviewSettings(): LlmReviewSettings {
  const requested = (process.env.NX_INBOX_LLM_REVIEW ?? "").trim().toLowerCase() === "true";
  if (!requested) return { active: false, requested: false, missing: [] };
  const missing: string[] = [];
  if (!(process.env.NX_INBOX_LLM_BASE_URL ?? "").trim()) missing.push("NX_INBOX_LLM_BASE_URL");
  if (!(process.env.NX_INBOX_LLM_API_KEY ?? "").trim()) missing.push("NX_INBOX_LLM_API_KEY");
  if (!(process.env.NX_INBOX_LLM_MODEL ?? "").trim()) missing.push("NX_INBOX_LLM_MODEL");
  return { active: missing.length === 0, requested: true, missing };
}

export type ReviewDraft = {
  subject: string;
  text: string;
  replyToMessageId?: string;
  mailboxId: string;
};

function parseOnTopic(content: string): "ok" | "off_topic" | "unavailable" {
  const match = content.match(/\{[\s\S]*\}/);
  if (!match) return "unavailable";
  try {
    const parsed = JSON.parse(match[0]) as { onTopic?: unknown };
    if (parsed.onTopic === false) return "off_topic";
    if (parsed.onTopic === true) return "ok";
  } catch {
    return "unavailable";
  }
  return "unavailable";
}

export type OutboundReviewVerdict = "skip" | "ok" | "off_topic" | "unavailable";

export async function reviewOutboundDraft(
  draft: ReviewDraft,
  readSource: (messageId: string, mailboxId: string) => Promise<string | undefined>,
  fetchImpl: typeof fetch = fetch,
): Promise<OutboundReviewVerdict> {
  const settings = llmReviewSettings();
  if (!settings.active) return "skip";
  const base = (process.env.NX_INBOX_LLM_BASE_URL ?? "").trim().replace(/\/$/, "");
  const model = (process.env.NX_INBOX_LLM_MODEL ?? "").trim();
  const apiKey = (process.env.NX_INBOX_LLM_API_KEY ?? "").trim();
  try {
    let source = "";
    if (draft.replyToMessageId) {
      source = (await readSource(draft.replyToMessageId, draft.mailboxId)) ?? "";
    }
    const prompt = [
      "判断「回信」是否答非所问。",
      "若提供了「来信摘录」，看回信有没有回应来信里的问题。",
      "若没有来信摘录，只看回信是否与它自己的主题明显无关。",
      '只输出 JSON：{"onTopic":true} 或 {"onTopic":false}。不要输出正文。',
      "",
      `主题：${draft.subject}`,
      `回信：${draft.text}`,
      source ? `来信摘录：${source.slice(0, 1200)}` : "来信摘录：（无）",
    ].join("\n");
    const response = await fetchImpl(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          { role: "system", content: "你是出站邮件审校。只输出要求的 JSON。" },
          { role: "user", content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return "unavailable";
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = payload.choices?.[0]?.message?.content ?? "";
    return parseOnTopic(content);
  } catch {
    return "unavailable";
  }
}
