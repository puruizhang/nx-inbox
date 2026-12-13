import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import {
  mobileApi,
  type MobilePushSubscriptionView,
  type PushTestDeliveryResult,
} from "@/api/client";
import type { ServerInstanceRecord } from "@/db/sqlite";
import {
  extractNotificationData,
  isMobilePushEventName,
  validateUnifiedPushUrl,
  zeroBodyFallbackText,
  type MobilePushEventName,
  type MobilePushTransport,
  type PushMode,
  type PushQuietHoursConfig,
} from "./push-utils";

const ANDROID_GATE_CHANNEL_ID = "nx-gate";
const ANDROID_MAIL_CHANNEL_ID = "nx-mail";
const PREVIEW_TIMEOUT_MS = 3500;

let channelsReady = false;

export async function ensureNotificationChannels(): Promise<void> {
  if (Platform.OS !== "android" || channelsReady) return;
  try {
    await Promise.all([
      Notifications.setNotificationChannelAsync(ANDROID_GATE_CHANNEL_ID, {
        name: "发信闸门与审批",
        importance: Notifications.AndroidImportance.HIGH,
        vibrationPattern: [0, 200, 120, 200],
        lightColor: "#0f766e",
        bypassDnd: false,
        showBadge: true,
      }),
      Notifications.setNotificationChannelAsync(ANDROID_MAIL_CHANNEL_ID, {
        name: "新邮件提醒",
        importance: Notifications.AndroidImportance.DEFAULT,
        lightColor: "#0f766e",
        showBadge: true,
      }),
    ]);
    channelsReady = true;
  } catch {
  }
}

export async function requestPushPermission(): Promise<boolean> {
  const existing = await Notifications.getPermissionsAsync();
  if (
    existing.granted ||
    existing.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL
  ) {
    return true;
  }
  const requested = await Notifications.requestPermissionsAsync({
    ios: {
      allowAlert: true,
      allowBadge: true,
      allowSound: true,
    },
  });
  return Boolean(
    requested.granted ||
      requested.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL,
  );
}

function relayTransportForPlatform(): MobilePushTransport {
  return Platform.OS === "ios" ? "apns_relay" : "fcm_relay";
}

function attachLocalTimezoneOffset(quietHours: PushQuietHoursConfig): PushQuietHoursConfig {
  return {
    enabled: quietHours.enabled,
    startHour: quietHours.startHour,
    endHour: quietHours.endHour,
    allowApprovals: quietHours.allowApprovals,
    timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
  };
}

export type SyncPushResult =
  | { ok: true; mode: PushMode; subscription?: MobilePushSubscriptionView; deleted?: boolean }
  | { ok: false; message: string };

export async function syncPushSubscription(params: {
  instance: ServerInstanceRecord;
  mode: PushMode;
  unifiedPushEndpoint: string;
  events: MobilePushEventName[];
  quietHours: PushQuietHoursConfig;
}): Promise<SyncPushResult> {
  const { instance, mode, unifiedPushEndpoint, events, quietHours } = params;

  if (mode === "sse_only") {
    const res = await mobileApi.deletePushSubscription(instance);
    return { ok: true, mode, deleted: res.deleted };
  }

  if (events.length === 0) {
    return { ok: false, message: "请至少开启一类推送事件" };
  }

  const normalizedQuietHours = attachLocalTimezoneOffset(quietHours);

  if (mode === "unifiedpush") {
    const validated = validateUnifiedPushUrl(unifiedPushEndpoint);
    if (!validated.ok) {
      return { ok: false, message: validated.message };
    }
    const subscription = await mobileApi.upsertPushSubscription(instance, {
      transport: "unifiedpush",
      endpointOrToken: validated.url,
      events,
      quietHours: normalizedQuietHours,
    });
    return { ok: true, mode, subscription };
  }

  // mode === "relay"
  const granted = await requestPushPermission();
  if (!granted) {
    return {
      ok: false,
      message: "未授予系统通知权限，请在系统设置中开启通知后重试",
    };
  }
  await ensureNotificationChannels();

  let deviceToken: string;
  try {
    const tokenRes = await Notifications.getDevicePushTokenAsync();
    deviceToken = typeof tokenRes.data === "string" ? tokenRes.data.trim() : "";
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error ?? "");
    if (/firebase|fcm|gms|play\s*services|apns|simulator/i.test(detail)) {
      return {
        ok: false,
        message:
          "当前设备或构建暂未集成系统推送凭证（FCM/APNs），建议改用自托管 UnifiedPush (ntfy) 或仅前台 SSE",
      };
    }
    return {
      ok: false,
      message: detail || "获取设备推送令牌失败，建议改用 UnifiedPush 或仅前台 SSE",
    };
  }

  if (!deviceToken) {
    return {
      ok: false,
      message: "未能获取到有效的设备推送令牌",
    };
  }

  const subscription = await mobileApi.upsertPushSubscription(instance, {
    transport: relayTransportForPlatform(),
    endpointOrToken: deviceToken,
    events,
    quietHours: normalizedQuietHours,
  });
  return { ok: true, mode, subscription };
}

export async function saveAndTestUnifiedPush(params: {
  instance: ServerInstanceRecord;
  unifiedPushEndpoint: string;
  events: MobilePushEventName[];
  quietHours: PushQuietHoursConfig;
}): Promise<
  | { ok: true; subscription: MobilePushSubscriptionView; delivery: PushTestDeliveryResult }
  | { ok: false; message: string }
> {
  const synced = await syncPushSubscription({
    instance: params.instance,
    mode: "unifiedpush",
    unifiedPushEndpoint: params.unifiedPushEndpoint,
    events: params.events,
    quietHours: params.quietHours,
  });
  if (!synced.ok || !synced.subscription) {
    return { ok: false, message: synced.ok ? "保存订阅失败" : synced.message };
  }
  const delivery = await mobileApi.sendTestPush(params.instance);
  if (!delivery.ok) {
    const reason = delivery.errorCode || (delivery.httpStatus ? `HTTP ${delivery.httpStatus}` : "投递失败");
    return { ok: false, message: `订阅已保存，但测试推送未成功：${reason}` };
  }
  return { ok: true, subscription: synced.subscription, delivery };
}

export async function sendRelayTestPush(
  instance: ServerInstanceRecord,
): Promise<{ ok: true; delivery: PushTestDeliveryResult } | { ok: false; message: string }> {
  const delivery = await mobileApi.sendTestPush(instance);
  if (!delivery.ok) {
    if (delivery.errorCode === "relay_not_configured") {
      return {
        ok: false,
        message: "服务端尚未配置 NX_INBOX_PUSH_RELAY_URL，请在服务端启用中继或改用 UnifiedPush",
      };
    }
    const reason = delivery.errorCode || (delivery.httpStatus ? `HTTP ${delivery.httpStatus}` : "投递失败");
    return { ok: false, message: `测试推送失败：${reason}` };
  }
  return { ok: true, delivery };
}

export function configureForegroundNotificationHandler(): void {
  void ensureNotificationChannels();
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const data = notification.request.content.data;
      if (data && data.__hydrated === true) {
        return {
          shouldShowAlert: true,
          shouldPlaySound: true,
          shouldSetBadge: false,
          priority: Notifications.AndroidNotificationPriority.HIGH,
        };
      }
      const extracted = extractNotificationData(notification);
      const event = typeof extracted?.event === "string" ? extracted.event.trim() : "";
      const resourceId = typeof extracted?.resourceId === "string" ? extracted.resourceId.trim() : "";
      if (isMobilePushEventName(event) && resourceId) {
        // Suppress raw zero-body push in foreground; hydrateForegroundNotification presents the resolved copy once.
        return {
          shouldShowAlert: false,
          shouldPlaySound: false,
          shouldSetBadge: false,
        };
      }
      return {
        shouldShowAlert: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
      };
    },
  });
}

async function fetchPreviewWithTimeout(
  instance: ServerInstanceRecord,
  event: MobilePushEventName,
  resourceId: string,
  mailboxId?: string,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      mobileApi.fetchNotifyPreview(instance, event, resourceId, true, mailboxId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("notify_preview_timeout")), PREVIEW_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function hydrateForegroundNotification(
  notification: Notifications.Notification,
  opts: {
    instance: ServerInstanceRecord | null;
    zeroBodyOnly: boolean;
  },
): Promise<void> {
  const rawContentData = notification.request.content.data;
  if (rawContentData && rawContentData.__hydrated === true) {
    return;
  }

  const extracted = extractNotificationData(notification);
  if (!extracted) return;

  const event = typeof extracted.event === "string" ? extracted.event.trim() : "";
  const resourceId = typeof extracted.resourceId === "string" ? extracted.resourceId.trim() : "";
  const mailboxId = typeof extracted.mailboxId === "string" ? extracted.mailboxId.trim() : undefined;

  if (!isMobilePushEventName(event) || !resourceId) {
    return;
  }

  const fallback = zeroBodyFallbackText(event);
  let title = fallback.title;
  let subtitle: string | undefined;
  let body = fallback.body;

  if (!opts.zeroBodyOnly && opts.instance) {
    try {
      const preview = await fetchPreviewWithTimeout(opts.instance, event, resourceId, mailboxId);
      if (preview.title) title = preview.title;
      if (preview.subtitle) subtitle = preview.subtitle;
      if (preview.subjectPreview) {
        body = preview.subtitle
          ? `${preview.subtitle} · ${preview.subjectPreview}`
          : preview.subjectPreview;
      } else if (preview.subtitle) {
        body = preview.subtitle;
      }
    } catch {
      // Strictly fall back to zero-body safe Chinese copy on timeout/offline/error.
    }
  }

  await ensureNotificationChannels();
  const channelId = event === "mail.received" ? ANDROID_MAIL_CHANNEL_ID : ANDROID_GATE_CHANNEL_ID;

  await Notifications.scheduleNotificationAsync({
    content: {
      title,
      ...(subtitle ? { subtitle } : {}),
      body,
      sound: "default",
      data: {
        ...extracted,
        event,
        resourceId,
        ...(mailboxId ? { mailboxId } : {}),
        __hydrated: true,
      },
    },
    trigger: Platform.OS === "android" ? { channelId } : null,
  });
}
