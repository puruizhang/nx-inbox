export type MobilePushTransport = "apns_relay" | "fcm_relay" | "unifiedpush";

export const MOBILE_PUSH_EVENTS = [
  "draft.prepared",
  "approval.requested",
  "draft.expiring",
  "mail.received",
] as const;

export type MobilePushEventName = (typeof MOBILE_PUSH_EVENTS)[number];
export type MobilePushDeliverEventName = MobilePushEventName | "push.test";

export type PushMode = "relay" | "unifiedpush" | "sse_only";

export interface PushQuietHoursConfig {
  enabled: boolean;
  startHour: number;
  endHour: number;
  allowApprovals: boolean;
  timezoneOffsetMinutes?: number;
}

export const DEFAULT_PUSH_EVENTS: readonly MobilePushEventName[] = [
  "draft.prepared",
  "approval.requested",
  "draft.expiring",
  "mail.received",
];

export const DEFAULT_QUIET_HOURS: PushQuietHoursConfig = {
  enabled: false,
  startHour: 23,
  endHour: 8,
  allowApprovals: true,
};

export interface ZeroBodyNotificationCopy {
  title: string;
  body: string;
}

export function isMobilePushEventName(value: unknown): value is MobilePushEventName {
  return (
    typeof value === "string" &&
    (MOBILE_PUSH_EVENTS as readonly string[]).includes(value)
  );
}

export function zeroBodyFallbackText(event: unknown): ZeroBodyNotificationCopy {
  switch (event) {
    case "draft.prepared":
      return {
        title: "AI 已起草邮件",
        body: "有一封新的待确认外发草稿，点击前往发信闸门核对。",
      };
    case "approval.requested":
      return {
        title: "有邮件待你确认发送",
        body: "同事发来跨人外发审批请求，点击前往闸门审核。",
      };
    case "draft.expiring":
      return {
        title: "待确认草稿即将过期",
        body: "发信闸门草稿即将到期，请及时处理以免失效。",
      };
    case "mail.received":
      return {
        title: "收到新邮件",
        body: "你的邮箱有新邮件到达，打开应用查看详情。",
      };
    case "push.test":
      return {
        title: "推送通道测试成功",
        body: "Nx Inbox 零正文推送链路工作正常。",
      };
    default:
      return {
        title: "Nx Inbox 提醒",
        body: "有一条新通知，请打开应用查看。",
      };
  }
}

export function resolveNotificationRoute(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const record = data as Record<string, unknown>;
  const event = typeof record.event === "string" ? record.event.trim() : "";
  const rawResourceId = typeof record.resourceId === "string" ? record.resourceId.trim() : "";

  if (!event || !rawResourceId || rawResourceId === "." || rawResourceId === ".." || /[\r\n\0]/.test(rawResourceId)) {
    return null;
  }

  if (
    event === "draft.prepared" ||
    event === "approval.requested" ||
    event === "draft.expiring"
  ) {
    return `/gate/${encodeURIComponent(rawResourceId)}`;
  }

  if (event === "mail.received") {
    const rawMailboxId = typeof record.mailboxId === "string" ? record.mailboxId.trim() : "";
    const base = `/mail/${encodeURIComponent(rawResourceId)}`;
    if (rawMailboxId && !/[\r\n\0]/.test(rawMailboxId)) {
      return `${base}?mailboxId=${encodeURIComponent(rawMailboxId)}`;
    }
    return base;
  }

  return null;
}

export function extractNotificationData(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object") {
    return null;
  }
  const obj = input as Record<string, unknown>;

  // Support direct NotificationResponse -> notification -> request -> content/trigger
  const notification =
    obj.notification && typeof obj.notification === "object"
      ? (obj.notification as Record<string, unknown>)
      : obj;
  const request =
    notification.request && typeof notification.request === "object"
      ? (notification.request as Record<string, unknown>)
      : notification;
  const content =
    request.content && typeof request.content === "object"
      ? (request.content as Record<string, unknown>)
      : null;

  if (content && content.data && typeof content.data === "object" && !Array.isArray(content.data)) {
    const candidate = content.data as Record<string, unknown>;
    if (typeof candidate.event === "string" || typeof candidate.resourceId === "string") {
      return candidate;
    }
    if (typeof candidate.body === "string") {
      try {
        const parsed = JSON.parse(candidate.body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
      }
    }
  }

  const trigger =
    request.trigger && typeof request.trigger === "object"
      ? (request.trigger as Record<string, unknown>)
      : null;
  const remoteMessage =
    trigger?.remoteMessage && typeof trigger.remoteMessage === "object"
      ? (trigger.remoteMessage as Record<string, unknown>)
      : null;
  if (remoteMessage?.data && typeof remoteMessage.data === "object" && !Array.isArray(remoteMessage.data)) {
    return remoteMessage.data as Record<string, unknown>;
  }

  if (typeof obj.event === "string" || typeof obj.resourceId === "string") {
    return obj;
  }

  return null;
}

export function validateUnifiedPushUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; message: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, message: "请输入 UnifiedPush / ntfy 的 HTTPS 推送地址" };
  }
  if (trimmed.length > 2048 || /[\r\n\0\s]/.test(trimmed)) {
    return { ok: false, message: "推送地址格式无效或包含空白字符" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: "推送地址不是合法的 URL" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, message: "UnifiedPush 推送地址必须使用 https:// 加密连接" };
  }
  if (!parsed.hostname) {
    return { ok: false, message: "推送地址缺少主机名" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: "推送地址不允许内嵌账号密码" };
  }
  return { ok: true, url: parsed.toString() };
}

export function parsePushEventsJson(raw: string | undefined): MobilePushEventName[] {
  if (!raw) return [...DEFAULT_PUSH_EVENTS];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_PUSH_EVENTS];
    const out: MobilePushEventName[] = [];
    for (const item of parsed) {
      if (isMobilePushEventName(item) && !out.includes(item)) {
        out.push(item);
      }
    }
    return out.length > 0 ? out : [...DEFAULT_PUSH_EVENTS];
  } catch {
    return [...DEFAULT_PUSH_EVENTS];
  }
}

export function parseQuietHoursJson(raw: string | undefined): PushQuietHoursConfig {
  if (!raw) return { ...DEFAULT_QUIET_HOURS };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_QUIET_HOURS };
    }
    const rec = parsed as Record<string, unknown>;
    const startHour = Number(rec.startHour);
    const endHour = Number(rec.endHour);
    return {
      enabled: rec.enabled === true,
      startHour: Number.isInteger(startHour) && startHour >= 0 && startHour <= 23 ? startHour : 23,
      endHour: Number.isInteger(endHour) && endHour >= 0 && endHour <= 23 ? endHour : 8,
      allowApprovals: rec.allowApprovals !== false,
    };
  } catch {
    return { ...DEFAULT_QUIET_HOURS };
  }
}

export function formatQuietHour(hour: number): string {
  const safe = ((Math.trunc(hour) % 24) + 24) % 24;
  return `${String(safe).padStart(2, "0")}:00`;
}

export const PUSH_PREF_KEYS = [
  "pushChannel",
  "unifiedPushEndpoint",
  "pushEvents",
  "quietHours",
  "zeroBodyOnly",
] as const;

export type PushPrefKey = (typeof PUSH_PREF_KEYS)[number];

export interface InstancePushPreferences {
  zeroBodyOnly: boolean;
  pushChannel: PushMode;
  unifiedPushEndpoint: string;
  pushEvents: MobilePushEventName[];
  quietHours: PushQuietHoursConfig;
}

export function scopedPushPrefKey(key: PushPrefKey, instanceId: string): string {
  return `${key}:${instanceId}`;
}

export function parsePushChannelPref(raw: string | undefined): PushMode {
  if (raw === "unifiedpush") return "unifiedpush";
  if (raw === "sse_only" || raw === "foreground_sse") return "sse_only";
  return "relay";
}

export function defaultInstancePushPreferences(): InstancePushPreferences {
  return {
    zeroBodyOnly: true,
    pushChannel: "relay",
    unifiedPushEndpoint: "",
    pushEvents: [...DEFAULT_PUSH_EVENTS],
    quietHours: { ...DEFAULT_QUIET_HOURS },
  };
}

export function resolveInstancePushPreferences(
  prefs: Record<string, string>,
  instanceId: string | null,
): {
  values: InstancePushPreferences;
  migratedEntries: Array<{ key: string; value: string }>;
  legacyKeysToClear: PushPrefKey[];
} {
  if (!instanceId) {
    return {
      values: defaultInstancePushPreferences(),
      migratedEntries: [],
      legacyKeysToClear: [],
    };
  }

  const migratedEntries: Array<{ key: string; value: string }> = [];
  const legacyKeysToClear: PushPrefKey[] = [];
  const resolved: Partial<Record<PushPrefKey, string>> = {};

  for (const key of PUSH_PREF_KEYS) {
    const namespacedKey = scopedPushPrefKey(key, instanceId);
    const namespacedVal = prefs[namespacedKey];
    const legacyVal = prefs[key];
    if (namespacedVal !== undefined) {
      resolved[key] = namespacedVal;
    } else if (legacyVal !== undefined) {
      resolved[key] = legacyVal;
      migratedEntries.push({ key: namespacedKey, value: legacyVal });
    }
    if (legacyVal !== undefined) {
      legacyKeysToClear.push(key);
    }
  }

  return {
    values: {
      zeroBodyOnly: resolved.zeroBodyOnly !== "0",
      pushChannel: parsePushChannelPref(resolved.pushChannel),
      unifiedPushEndpoint: resolved.unifiedPushEndpoint ?? "",
      pushEvents: parsePushEventsJson(resolved.pushEvents),
      quietHours: parseQuietHoursJson(resolved.quietHours),
    },
    migratedEntries,
    legacyKeysToClear,
  };
}

export function resolveSseInvalidationKeys(
  frame: { event: string; data: string },
  instanceId: string,
): string[][] {
  let parsed: Record<string, unknown> = {};
  if (frame.data) {
    try {
      const raw: unknown = JSON.parse(frame.data);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
    }
  }

  const eventName =
    frame.event === "message" && typeof parsed.event === "string"
      ? parsed.event
      : frame.event;
  const resourceId =
    typeof parsed.resourceId === "string"
      ? parsed.resourceId
      : typeof parsed.draftId === "string"
        ? parsed.draftId
        : "";

  if (
    eventName === "draft.prepared" ||
    eventName === "approval.requested" ||
    eventName === "draft.expiring" ||
    eventName === "draft.sent" ||
    eventName === "draft.rejected"
  ) {
    const keys: string[][] = [
      ["gate-queue", instanceId],
      ["gate", instanceId],
    ];
    if (resourceId) {
      keys.push(["draft-detail", instanceId, resourceId]);
    }
    return keys;
  }

  if (eventName === "resync") {
    return [
      ["gate-queue", instanceId],
      ["gate", instanceId],
      ["inbox-headers", instanceId],
      ["inbox", instanceId],
    ];
  }

  if (eventName === "mail.received") {
    return [
      ["inbox-headers", instanceId],
      ["inbox", instanceId],
    ];
  }

  return [];
}
