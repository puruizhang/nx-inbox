import type { Message, ThreadMessage } from "./api";

type AuthSnapshot = {
  authenticated: boolean;
  user?: { laterConnect: boolean; hasMailboxes: boolean; role?: string } | null;
  enabled: boolean;
};

const FULL_CACHE_TTL_MS = 3 * 60 * 1000;
const FULL_CACHE_MAX = 20;
const AUTH_CACHE_TTL_MS = 15 * 1000;

const previewByKey = new Map<string, Message>();
const fullByKey = new Map<string, { message: Message; thread?: ThreadMessage[]; at: number }>();
let authSnapshot: { state: AuthSnapshot; at: number } | null = null;

function mailKey(id: string, mailboxId?: string): string {
  return mailboxId ? `${mailboxId}::${id}` : id;
}

export function rememberMailPreview(message: Message): void {
  const preview: Message = {
    id: message.id,
    mailboxId: message.mailboxId,
    subject: message.subject,
    from: message.from,
    to: message.to,
    receivedAt: message.receivedAt,
    labels: message.labels,
    unread: message.unread,
    starred: message.starred,
    attachments: message.attachments,
    conversationId: message.conversationId,
  };
  previewByKey.set(mailKey(message.id, message.mailboxId), preview);
  previewByKey.set(mailKey(message.id), preview);
  while (previewByKey.size > 60) {
    const oldest = previewByKey.keys().next().value;
    if (oldest === undefined) break;
    previewByKey.delete(oldest);
  }
}

export function getMailPreview(id: string, mailboxId?: string): Message | null {
  return previewByKey.get(mailKey(id, mailboxId)) ?? previewByKey.get(mailKey(id)) ?? null;
}

export function rememberFullMessage(message: Message, thread?: ThreadMessage[]): void {
  const key = mailKey(message.id, message.mailboxId);
  const existing = fullByKey.get(key);
  fullByKey.delete(key);
  fullByKey.set(key, {
    message,
    thread: thread ?? existing?.thread,
    at: Date.now(),
  });
  while (fullByKey.size > FULL_CACHE_MAX) {
    const oldest = fullByKey.keys().next().value;
    if (oldest === undefined) break;
    fullByKey.delete(oldest);
  }
}

export function getFullMessage(
  id: string,
  mailboxId?: string,
): { message: Message; thread?: ThreadMessage[] } | null {
  const now = Date.now();
  const candidates = [mailKey(id, mailboxId), mailKey(id)];
  for (const key of candidates) {
    const entry = fullByKey.get(key);
    if (!entry) continue;
    if (now - entry.at >= FULL_CACHE_TTL_MS) {
      fullByKey.delete(key);
      continue;
    }
    fullByKey.delete(key);
    fullByKey.set(key, entry);
    return { message: entry.message, thread: entry.thread };
  }
  for (const [key, entry] of fullByKey) {
    if (entry.message.id !== id) continue;
    if (mailboxId && entry.message.mailboxId !== mailboxId) continue;
    if (now - entry.at >= FULL_CACHE_TTL_MS) {
      fullByKey.delete(key);
      continue;
    }
    return { message: entry.message, thread: entry.thread };
  }
  return null;
}

export function patchCachedMessage(id: string, patch: Partial<Message>): void {
  for (const [key, preview] of previewByKey) {
    if (preview.id === id) previewByKey.set(key, { ...preview, ...patch });
  }
  for (const [key, entry] of fullByKey) {
    if (entry.message.id === id) {
      fullByKey.set(key, { ...entry, message: { ...entry.message, ...patch } });
    }
  }
}

export function evictCachedMessage(id: string): void {
  for (const [key, preview] of previewByKey) {
    if (preview.id === id) previewByKey.delete(key);
  }
  for (const [key, entry] of fullByKey) {
    if (entry.message.id === id) fullByKey.delete(key);
  }
}

export function rememberAuthState(state: AuthSnapshot): void {
  authSnapshot = state.authenticated ? { state, at: Date.now() } : null;
}

export function getFreshAuthState(): AuthSnapshot | null {
  if (!authSnapshot) return null;
  if (Date.now() - authSnapshot.at >= AUTH_CACHE_TTL_MS) {
    authSnapshot = null;
    return null;
  }
  return authSnapshot.state;
}

export function clearAuthState(): void {
  authSnapshot = null;
}

export function clearMailRuntimeCaches(): void {
  previewByKey.clear();
  fullByKey.clear();
  authSnapshot = null;
}
