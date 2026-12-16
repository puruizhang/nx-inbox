import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { SafeAreaView } from "react-native-safe-area-context";
import { mobileApi } from "@/api/client";
import { AppIcon } from "@/components/AppIcon";
import {
  saveAndTestUnifiedPush,
  sendRelayTestPush,
  syncPushSubscription,
} from "@/push/push-service";
import {
  formatQuietHour,
  validateUnifiedPushUrl,
  type MobilePushEventName,
} from "@/push/push-utils";
import { useActiveInstance, useAppStore, type PushChannel } from "@/state/app-store";
import { purgeInstanceQueries, purgeSensitiveMemoryCaches } from "@/state/query-client";
import { MONO_FONT, RADIUS, useTheme, type ThemeMode } from "@/theme/tokens";

export default function SettingsScreen() {
  const palette = useTheme();
  const router = useRouter();

  const instances = useAppStore((s) => s.instances);
  const activeInstance = useActiveInstance();
  const themeMode = useAppStore((s) => s.themeMode);
  const biometricGateEnabled = useAppStore((s) => s.biometricGateEnabled);
  const zeroBodyOnly = useAppStore((s) => s.zeroBodyOnly);
  const pushChannel = useAppStore((s) => s.pushChannel);
  const unifiedPushEndpoint = useAppStore((s) => s.unifiedPushEndpoint);
  const pushEvents = useAppStore((s) => s.pushEvents);
  const quietHours = useAppStore((s) => s.quietHours);
  const sseStatus = useAppStore((s) => s.sseStatus);

  const switchInstance = useAppStore((s) => s.switchInstance);
  const logoutInstance = useAppStore((s) => s.logoutInstance);
  const setThemeMode = useAppStore((s) => s.setThemeMode);
  const setBiometricGateEnabled = useAppStore((s) => s.setBiometricGateEnabled);
  const setZeroBodyOnly = useAppStore((s) => s.setZeroBodyOnly);
  const setPushChannel = useAppStore((s) => s.setPushChannel);
  const setUnifiedPushEndpoint = useAppStore((s) => s.setUnifiedPushEndpoint);
  const setPushEvents = useAppStore((s) => s.setPushEvents);
  const setQuietHours = useAppStore((s) => s.setQuietHours);

  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [endpointDraft, setEndpointDraft] = useState(unifiedPushEndpoint);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNotice, setPushNotice] = useState<{ text: string; isError?: boolean } | null>(null);

  useEffect(() => {
    setEndpointDraft(unifiedPushEndpoint);
    setPushNotice(null);
  }, [unifiedPushEndpoint, activeInstance?.id]);

  const sendSummaryQuery = useQuery({
    queryKey: ["send-summary", activeInstance?.id ?? "none"],
    enabled: Boolean(activeInstance),
    queryFn: async () => {
      if (!activeInstance) return null;
      return mobileApi.getSendSummary(activeInstance.id);
    },
  });

  const sessionsQuery = useQuery({
    queryKey: ["account-sessions", activeInstance?.id ?? "none"],
    enabled: Boolean(activeInstance),
    queryFn: async () => {
      if (!activeInstance) return [];
      return mobileApi.listSessions(activeInstance.id);
    },
  });

  const handleLogoutCurrent = () => {
    if (!activeInstance || loggingOut) return;
    Alert.alert(
      "退出当前实例？",
      `将吊销 ${activeInstance.label} 的移动会话，并擦除 Keychain 口令与本地元数据缓存。`,
      [
        { text: "取消", style: "cancel" },
        {
          text: "退出并清除",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setLoggingOut(true);
              try {
                const targetId = activeInstance.id;
                purgeSensitiveMemoryCaches();
                purgeInstanceQueries(targetId);
                await logoutInstance(targetId);
                if (useAppStore.getState().instances.length === 0) {
                  router.replace("/(auth)/login");
                }
              } finally {
                setLoggingOut(false);
              }
            })();
          },
        },
      ],
    );
  };

  const handleRevokeSession = (sessionId: string, label: string) => {
    if (!activeInstance) return;
    Alert.alert("远程吊销设备会话？", `吊销后「${label}」将立即失去访问权限。`, [
      { text: "取消", style: "cancel" },
      {
        text: "立即吊销",
        style: "destructive",
        onPress: () => {
          void (async () => {
            setRevokingId(sessionId);
            try {
              await mobileApi.revokeSession(activeInstance.id, sessionId);
              await sessionsQuery.refetch();
            } catch (err) {
              Alert.alert("吊销失败", err instanceof Error ? err.message : "请稍后重试");
            } finally {
              setRevokingId(null);
            }
          })();
        },
      },
    ]);
  };

  const openWebConsole = async () => {
    if (!activeInstance) return;
    await WebBrowser.openBrowserAsync(activeInstance.baseUrl);
  };

  const themeOptions: Array<{ value: ThemeMode; label: string }> = [
    { value: "system", label: "跟随系统" },
    { value: "light", label: "浅色" },
    { value: "dark", label: "深色" },
  ];

  const pushOptions: Array<{ value: PushChannel; label: string }> = [
    { value: "relay", label: "无状态中继" },
    { value: "unifiedpush", label: "UnifiedPush" },
    { value: "sse_only", label: "仅前台 SSE" },
  ];

  const pushEventItems: Array<{
    key: MobilePushEventName;
    title: string;
    subtitle: string;
  }> = [
    {
      key: "draft.prepared",
      title: "AI 新起草待确认草稿",
      subtitle: "MCP / Agent 生成草稿进入 30 分钟发信闸门时提醒",
    },
    {
      key: "approval.requested",
      title: "同事跨人审批请求",
      subtitle: "他人请求你确认外发邮件时高优先级提醒",
    },
    {
      key: "draft.expiring",
      title: "草稿即将过期提醒",
      subtitle: "距离自动销毁不足 5 分钟时提醒",
    },
    {
      key: "mail.received",
      title: "新邮件到达",
      subtitle: "监听到收件箱新邮件到达时零正文唤醒",
    },
  ];

  const runPushSync = async (overrides?: {
    mode?: PushChannel;
    endpoint?: string;
    events?: MobilePushEventName[];
    quiet?: typeof quietHours;
  }) => {
    if (!activeInstance || pushBusy) return;
    const mode = overrides?.mode ?? pushChannel;
    const endpoint = overrides?.endpoint ?? endpointDraft;
    const events = overrides?.events ?? pushEvents;
    const quiet = overrides?.quiet ?? quietHours;

    setPushBusy(true);
    setPushNotice(null);
    try {
      const res = await syncPushSubscription({
        instance: activeInstance,
        mode,
        unifiedPushEndpoint: endpoint,
        events,
        quietHours: quiet,
      });
      if (!res.ok) {
        setPushNotice({ text: res.message, isError: true });
        return;
      }
      if (mode === "sse_only") {
        setPushNotice({ text: "已切换为仅前台 SSE，服务端推送订阅已清除" });
      } else if (mode === "unifiedpush") {
        setPushNotice({ text: "已向自托管服务器同步 UnifiedPush 订阅" });
      } else {
        setPushNotice({ text: "设备推送令牌与零正文订阅规则已同步" });
      }
    } catch (err) {
      setPushNotice({
        text: err instanceof Error ? err.message : "同步推送订阅失败",
        isError: true,
      });
    } finally {
      setPushBusy(false);
    }
  };

  const handleSelectPushChannel = async (next: PushChannel) => {
    await setPushChannel(next);
    setPushNotice(null);
    if (!activeInstance) return;
    if (next === "sse_only" || next === "relay") {
      await runPushSync({ mode: next });
    } else if (next === "unifiedpush" && validateUnifiedPushUrl(endpointDraft).ok) {
      await runPushSync({ mode: next, endpoint: endpointDraft });
    }
  };

  const handleSaveAndTestUnifiedPush = async () => {
    if (!activeInstance || pushBusy) return;
    const trimmed = endpointDraft.trim();
    const check = validateUnifiedPushUrl(trimmed);
    if (!check.ok) {
      setPushNotice({ text: check.message, isError: true });
      return;
    }
    setPushBusy(true);
    setPushNotice(null);
    try {
      await setUnifiedPushEndpoint(check.url);
      const res = await saveAndTestUnifiedPush({
        instance: activeInstance,
        unifiedPushEndpoint: check.url,
        events: pushEvents,
        quietHours,
      });
      if (!res.ok) {
        setPushNotice({ text: res.message, isError: true });
        return;
      }
      setPushNotice({
        text: `保存并测试推送成功（HTTP ${res.delivery.httpStatus ?? 200}）`,
      });
    } catch (err) {
      setPushNotice({
        text: err instanceof Error ? err.message : "保存并测试推送失败",
        isError: true,
      });
    } finally {
      setPushBusy(false);
    }
  };

  const handleRelayTest = async () => {
    if (!activeInstance || pushBusy) return;
    setPushBusy(true);
    setPushNotice(null);
    try {
      const synced = await syncPushSubscription({
        instance: activeInstance,
        mode: "relay",
        unifiedPushEndpoint: endpointDraft,
        events: pushEvents,
        quietHours,
      });
      if (!synced.ok) {
        setPushNotice({ text: synced.message, isError: true });
        return;
      }
      const tested = await sendRelayTestPush(activeInstance);
      if (!tested.ok) {
        setPushNotice({ text: tested.message, isError: true });
        return;
      }
      setPushNotice({
        text: `中继测试推送成功（HTTP ${tested.delivery.httpStatus ?? 200}）`,
      });
    } catch (err) {
      setPushNotice({
        text: err instanceof Error ? err.message : "测试推送失败",
        isError: true,
      });
    } finally {
      setPushBusy(false);
    }
  };

  const handleToggleEvent = async (eventKey: MobilePushEventName, enabled: boolean) => {
    const next = enabled
      ? [...new Set([...pushEvents, eventKey])]
      : pushEvents.filter((item) => item !== eventKey);
    if (next.length === 0) {
      setPushNotice({ text: "至少需要保留一类订阅事件", isError: true });
      return;
    }
    await setPushEvents(next);
    if (
      activeInstance &&
      (pushChannel === "relay" ||
        (pushChannel === "unifiedpush" && validateUnifiedPushUrl(endpointDraft).ok))
    ) {
      await runPushSync({ events: next });
    }
  };

  const handleUpdateQuietHours = async (
    patch: Partial<typeof quietHours>,
    syncImmediately: boolean,
  ) => {
    const next = { ...quietHours, ...patch };
    await setQuietHours(next);
    if (
      syncImmediately &&
      activeInstance &&
      (pushChannel === "relay" ||
        (pushChannel === "unifiedpush" && validateUnifiedPushUrl(endpointDraft).ok))
    ) {
      await runPushSync({ quiet: next });
    }
  };

  const unifiedValidation =
    endpointDraft.trim().length > 0 ? validateUnifiedPushUrl(endpointDraft) : null;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]} edges={["top"]}>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={sendSummaryQuery.isRefetching || sessionsQuery.isRefetching}
            onRefresh={() => {
              void sendSummaryQuery.refetch();
              void sessionsQuery.refetch();
            }}
            tintColor={palette.accent}
          />
        }
      >
        <Text style={[styles.screenTitle, { color: palette.ink }]}>实例与隐私设置</Text>

        {/* Multi-instance section */}
        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
          <View style={styles.cardHeaderRow}>
            <Text style={[styles.cardTitle, { color: palette.ink }]}>已连接的自托管实例</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.push({ pathname: "/(auth)/login", params: { add: "1" } })
              }
              style={[
                styles.smallBtn,
                { backgroundColor: palette.accentSelected, borderColor: palette.accentBorder },
              ]}
            >
              <AppIcon name="plus" size={14} color={palette.accentInk} />
              <Text style={[styles.smallBtnText, { color: palette.accentInk }]}>添加实例</Text>
            </Pressable>
          </View>

          {instances.map((inst) => {
            const isActive = inst.id === activeInstance?.id;
            return (
              <Pressable
                key={inst.id}
                accessibilityRole="button"
                onPress={() => {
                  if (!isActive) void switchInstance(inst.id);
                }}
                style={[
                  styles.instanceRow,
                  {
                    backgroundColor: isActive ? palette.accentSelected : palette.surfaceSubtle,
                    borderColor: isActive ? palette.accentBorder : palette.layoutBorder,
                  },
                ]}
              >
                <View style={styles.flex}>
                  <View style={styles.instanceTop}>
                    <Text numberOfLines={1} style={[styles.instanceName, { color: palette.ink }]}>
                      {inst.label}
                    </Text>
                    <View style={[styles.roleBadge, { backgroundColor: palette.card }]}>
                      <Text style={[styles.roleText, { color: palette.muted }]}>{inst.role}</Text>
                    </View>
                  </View>
                  <Text numberOfLines={1} style={[styles.instanceSub, { color: palette.muted }]}>
                    {inst.userEmail} · v{inst.serverVersion}
                  </Text>
                  <Text numberOfLines={1} style={[styles.instanceUrl, { color: palette.muted }]}>
                    {inst.baseUrl}
                  </Text>
                </View>
                {isActive ? <AppIcon name="check" size={18} color={palette.accent} /> : null}
              </Pressable>
            );
          })}

          {activeInstance ? (
            <Pressable
              accessibilityRole="button"
              disabled={loggingOut}
              onPress={handleLogoutCurrent}
              style={[
                styles.logoutBtn,
                {
                  backgroundColor: palette.btnDangerBg,
                  borderColor: palette.btnDangerBorder,
                },
              ]}
            >
              {loggingOut ? (
                <ActivityIndicator size="small" color={palette.btnDangerFg} />
              ) : (
                <>
                  <AppIcon name="logout" size={16} color={palette.btnDangerFg} />
                  <Text style={[styles.logoutText, { color: palette.btnDangerFg }]}>
                    退出当前实例并擦除凭证
                  </Text>
                </>
              )}
            </Pressable>
          ) : null}
        </View>

        {/* Mailbox Connections Entry */}
        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
          <View style={styles.cardHeaderRow}>
            <Text style={[styles.cardTitle, { color: palette.ink }]}>邮箱连接管理</Text>
          </View>
          <Text style={[styles.mutedHint, { color: palette.muted }]}>
            绑定 IMAP / SMTP、Google / Microsoft 365 / Outlook.com 邮箱，或启停与吊销已有连接。
          </Text>
          {activeInstance ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => router.push("/mailboxes")}
              style={[
                styles.webConsoleBtn,
                { backgroundColor: palette.accentSelected, borderColor: palette.accentBorder },
              ]}
            >
              <Text style={[styles.webConsoleText, { color: palette.accentInk }]}>
                管理邮箱连接
              </Text>
              <AppIcon name="chevrons-right" size={16} color={palette.accentInk} />
            </Pressable>
          ) : null}
        </View>

        {/* Read-only send summary */}
        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
          <Text style={[styles.cardTitle, { color: palette.ink }]}>只读发送策略摘要</Text>
          {sendSummaryQuery.isLoading ? (
            <ActivityIndicator color={palette.accent} style={styles.inlineLoader} />
          ) : sendSummaryQuery.data ? (
            <View style={styles.summaryGrid}>
              <View style={[styles.summaryTile, { backgroundColor: palette.surfaceSubtle }]}>
                <Text style={[styles.summaryLabel, { color: palette.muted }]}>全局 DRY-RUN</Text>
                <Text
                  style={[
                    styles.summaryValue,
                    { color: sendSummaryQuery.data.dryRun ? palette.warn : palette.ok },
                  ]}
                >
                  {sendSummaryQuery.data.dryRun ? "已开启（仅模拟）" : "关闭（允许真发）"}
                </Text>
              </View>
              <View style={[styles.summaryTile, { backgroundColor: palette.surfaceSubtle }]}>
                <Text style={[styles.summaryLabel, { color: palette.muted }]}>本小时剩余配额</Text>
                <Text style={[styles.summaryValue, styles.tabular, { color: palette.ink }]}>
                  {sendSummaryQuery.data.hourlyRemaining} / {sendSummaryQuery.data.hourlyLimit}
                </Text>
              </View>
            </View>
          ) : (
            <Text style={[styles.mutedHint, { color: palette.muted }]}>暂无法获取发送摘要</Text>
          )}
        </View>

        {/* Security & Appearance */}
        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
          <Text style={[styles.cardTitle, { color: palette.ink }]}>外观与生物识别</Text>

          <Text style={[styles.subLabel, { color: palette.muted }]}>主题外观</Text>
          <View style={styles.pillGroup}>
            {themeOptions.map((opt) => {
              const active = themeMode === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: active }}
                  onPress={() => void setThemeMode(opt.value)}
                  style={[
                    styles.choicePill,
                    {
                      backgroundColor: active ? palette.accentSelected : palette.surfaceSubtle,
                      borderColor: active ? palette.accentBorder : palette.layoutBorder,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.choiceText,
                      { color: active ? palette.accentInk : palette.muted },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={[styles.switchRow, { borderTopColor: palette.layoutBorder }]}>
            <View style={styles.flex}>
              <Text style={[styles.switchTitle, { color: palette.ink }]}>Face ID / 指纹发信确认</Text>
              <Text style={[styles.switchSub, { color: palette.muted }]}>
                非 Dry-Run 真实发信时要求通过本地生物识别验证
              </Text>
            </View>
            <Switch
              value={biometricGateEnabled}
              onValueChange={(next) => void setBiometricGateEnabled(next)}
              trackColor={{ false: palette.uiBorder, true: palette.accent }}
            />
          </View>
        </View>

        {/* Zero-body Push & Foreground SSE */}
        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
          <View style={styles.cardHeaderRow}>
            <Text style={[styles.cardTitle, { color: palette.ink }]}>零正文推送与实时唤醒</Text>
            <View
              style={[
                styles.sseStatusChip,
                {
                  backgroundColor:
                    sseStatus === "connected"
                      ? palette.okBg
                      : sseStatus === "connecting"
                        ? palette.warnBg
                        : palette.surfaceMuted,
                },
              ]}
            >
              <Text
                style={[
                  styles.sseStatusText,
                  {
                    color:
                      sseStatus === "connected"
                        ? palette.ok
                        : sseStatus === "connecting"
                          ? palette.warn
                          : palette.muted,
                  },
                ]}
              >
                {sseStatus === "connected"
                  ? "SSE 在线"
                  : sseStatus === "connecting"
                    ? "重连中"
                    : "SSE 离线"}
              </Text>
            </View>
          </View>

          <View style={[styles.switchRow, { borderTopColor: palette.layoutBorder }]}>
            <View style={styles.flex}>
              <Text style={[styles.switchTitle, { color: palette.ink }]}>
                纯零正文唤醒（Zero-Body）
              </Text>
              <Text style={[styles.switchSub, { color: palette.muted }]}>
                {Platform.OS === "ios"
                  ? "开启后仅展示安全兜底文案；关闭后当前仅对应用前台通知生效（直接回源实例拉取标题与主题摘要），锁屏后台预览需配合 Xcode 原生 NotificationServiceExtension 构建。"
                  : "开启后仅展示安全兜底文案；关闭时应用直接回源自己的实例拉取标题与主题摘要"}
              </Text>
            </View>
            <Switch
              value={zeroBodyOnly}
              onValueChange={(next) => void setZeroBodyOnly(next)}
              trackColor={{ false: palette.uiBorder, true: palette.accent }}
            />
          </View>

          {Platform.OS === "ios" ? (
            <View
              style={[
                styles.noticeBanner,
                {
                  backgroundColor: zeroBodyOnly ? palette.infoBg : palette.warnBg,
                  borderColor: zeroBodyOnly ? palette.infoBorder : palette.warnBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.noticeText,
                  { color: zeroBodyOnly ? palette.info : palette.warn },
                ]}
              >
                iOS 说明：在未接入 Apple Team ID 并用 Xcode 构建原生 NotificationServiceExtension（桥接 App Group 与 Keychain Access Group）前，iOS 后台与锁屏推送仍固定展示零正文兜底文案；关闭此开关当前仅影响应用位于前台时的通知预览补全。
              </Text>
            </View>
          ) : null}

          <Text style={[styles.subLabel, { color: palette.muted }]}>推送通道模式</Text>
          <View style={styles.pillGroup}>
            {pushOptions.map((opt) => {
              const active = pushChannel === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: active }}
                  disabled={pushBusy}
                  onPress={() => void handleSelectPushChannel(opt.value)}
                  style={[
                    styles.choicePill,
                    {
                      backgroundColor: active ? palette.accentSelected : palette.surfaceSubtle,
                      borderColor: active ? palette.accentBorder : palette.layoutBorder,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.choiceText,
                      { color: active ? palette.accentInk : palette.muted },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {pushChannel === "relay" ? (
            <View style={[styles.modePanel, { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder }]}>
              <Text style={[styles.mutedHint, { color: palette.muted }]}>
                通过系统通道（Android FCM / iOS APNs）投递不超过 512 字节的零正文唤醒载荷，服务端中继不接触任何邮件正文。
              </Text>
              <View style={styles.actionRow}>
                <Pressable
                  accessibilityRole="button"
                  disabled={pushBusy || !activeInstance}
                  onPress={() => void runPushSync({ mode: "relay" })}
                  style={[styles.secondaryActionBtn, { backgroundColor: palette.btnSecondaryBg, borderColor: palette.btnSecondaryBorder }]}
                >
                  <Text style={[styles.secondaryActionText, { color: palette.btnSecondaryFg }]}>
                    注册并同步
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={pushBusy || !activeInstance}
                  onPress={() => void handleRelayTest()}
                  style={[styles.primaryActionBtn, { backgroundColor: palette.accent }]}
                >
                  {pushBusy ? (
                    <ActivityIndicator size="small" color={palette.accentPrimaryFg} />
                  ) : (
                    <Text style={[styles.primaryActionText, { color: palette.accentPrimaryFg }]}>
                      发送测试推送
                    </Text>
                  )}
                </Pressable>
              </View>
            </View>
          ) : null}

          {pushChannel === "unifiedpush" ? (
            <View style={[styles.modePanel, { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder }]}>
              <Text style={[styles.mutedHint, { color: palette.muted }]}>
                填写自建 ntfy 或兼容 UnifiedPush 的 HTTPS 端点地址，服务器将直接推送零正文 JSON。
              </Text>
              <TextInput
                value={endpointDraft}
                onChangeText={(text) => {
                  setEndpointDraft(text);
                  setPushNotice(null);
                }}
                onEndEditing={() => {
                  const trimmed = endpointDraft.trim();
                  if (trimmed !== unifiedPushEndpoint) {
                    void setUnifiedPushEndpoint(trimmed);
                  }
                }}
                placeholder="https://ntfy.example.com/nx-inbox-topic"
                placeholderTextColor={palette.disabledFg}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                style={[
                  styles.endpointInput,
                  {
                    backgroundColor: palette.card,
                    borderColor:
                      unifiedValidation && !unifiedValidation.ok
                        ? palette.dangerBorder
                        : palette.uiBorder,
                    color: palette.ink,
                  },
                ]}
              />
              {unifiedValidation && !unifiedValidation.ok ? (
                <Text style={[styles.validationHint, { color: palette.danger }]}>
                  {unifiedValidation.message}
                </Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                disabled={pushBusy || !activeInstance}
                onPress={() => void handleSaveAndTestUnifiedPush()}
                style={[styles.primaryActionBtn, { backgroundColor: palette.accent }]}
              >
                {pushBusy ? (
                  <ActivityIndicator size="small" color={palette.accentPrimaryFg} />
                ) : (
                  <Text style={[styles.primaryActionText, { color: palette.accentPrimaryFg }]}>
                    保存并测试推送
                  </Text>
                )}
              </Pressable>
            </View>
          ) : null}

          {pushChannel === "sse_only" ? (
            <View style={[styles.modePanel, { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder }]}>
              <Text style={[styles.mutedHint, { color: palette.muted }]}>
                仅在应用位于前台时保持 SSE 实时事件流，切入后台立即断开且不在服务端保存任何推送令牌。
              </Text>
            </View>
          ) : null}

          {pushNotice ? (
            <View
              style={[
                styles.noticeBanner,
                {
                  backgroundColor: pushNotice.isError ? palette.dangerBg : palette.okBg,
                  borderColor: pushNotice.isError ? palette.dangerBorder : palette.okBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.noticeText,
                  { color: pushNotice.isError ? palette.danger : palette.ok },
                ]}
              >
                {pushNotice.text}
              </Text>
            </View>
          ) : null}

          {pushChannel !== "sse_only" ? (
            <>
              <Text style={[styles.subLabel, { color: palette.muted }]}>订阅事件类型</Text>
              {pushEventItems.map((evt) => {
                const checked = pushEvents.includes(evt.key);
                return (
                  <View
                    key={evt.key}
                    style={[styles.switchRow, { borderTopColor: palette.layoutBorder }]}
                  >
                    <View style={styles.flex}>
                      <Text style={[styles.switchTitle, { color: palette.ink }]}>{evt.title}</Text>
                      <Text style={[styles.switchSub, { color: palette.muted }]}>
                        {evt.subtitle}
                      </Text>
                    </View>
                    <Switch
                      value={checked}
                      disabled={pushBusy}
                      onValueChange={(next) => void handleToggleEvent(evt.key, next)}
                      trackColor={{ false: palette.uiBorder, true: palette.accent }}
                    />
                  </View>
                );
              })}

              <View style={[styles.switchRow, { borderTopColor: palette.layoutBorder }]}>
                <View style={styles.flex}>
                  <Text style={[styles.switchTitle, { color: palette.ink }]}>夜间免打扰时段</Text>
                  <Text style={[styles.switchSub, { color: palette.muted }]}>
                    免打扰窗口内静默推送，减少非紧急打扰
                  </Text>
                </View>
                <Switch
                  value={quietHours.enabled}
                  disabled={pushBusy}
                  onValueChange={(next) => void handleUpdateQuietHours({ enabled: next }, true)}
                  trackColor={{ false: palette.uiBorder, true: palette.accent }}
                />
              </View>

              {quietHours.enabled ? (
                <View style={[styles.quietPanel, { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder }]}>
                  <View style={styles.quietStepperRow}>
                    <View style={styles.quietBox}>
                      <Text style={[styles.quietLabel, { color: palette.muted }]}>开始时间</Text>
                      <View style={styles.stepperControls}>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            void handleUpdateQuietHours(
                              { startHour: (quietHours.startHour + 23) % 24 },
                              false,
                            )
                          }
                          style={[styles.stepBtn, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}
                        >
                          <Text style={[styles.stepBtnText, { color: palette.ink }]}>-</Text>
                        </Pressable>
                        <Text style={[styles.hourValue, { color: palette.ink }]}>
                          {formatQuietHour(quietHours.startHour)}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            void handleUpdateQuietHours(
                              { startHour: (quietHours.startHour + 1) % 24 },
                              false,
                            )
                          }
                          style={[styles.stepBtn, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}
                        >
                          <Text style={[styles.stepBtnText, { color: palette.ink }]}>+</Text>
                        </Pressable>
                      </View>
                    </View>

                    <View style={styles.quietBox}>
                      <Text style={[styles.quietLabel, { color: palette.muted }]}>结束时间</Text>
                      <View style={styles.stepperControls}>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            void handleUpdateQuietHours(
                              { endHour: (quietHours.endHour + 23) % 24 },
                              false,
                            )
                          }
                          style={[styles.stepBtn, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}
                        >
                          <Text style={[styles.stepBtnText, { color: palette.ink }]}>-</Text>
                        </Pressable>
                        <Text style={[styles.hourValue, { color: palette.ink }]}>
                          {formatQuietHour(quietHours.endHour)}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            void handleUpdateQuietHours(
                              { endHour: (quietHours.endHour + 1) % 24 },
                              false,
                            )
                          }
                          style={[styles.stepBtn, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}
                        >
                          <Text style={[styles.stepBtnText, { color: palette.ink }]}>+</Text>
                        </Pressable>
                      </View>
                    </View>
                  </View>

                  <View style={[styles.switchRow, { borderTopColor: palette.layoutBorder }]}>
                    <View style={styles.flex}>
                      <Text style={[styles.switchTitle, { color: palette.ink }]}>
                        跨人审批穿透免打扰
                      </Text>
                      <Text style={[styles.switchSub, { color: palette.muted }]}>
                        开启后 `approval.requested` 仍会在免打扰时段即时唤醒
                      </Text>
                    </View>
                    <Switch
                      value={quietHours.allowApprovals}
                      disabled={pushBusy}
                      onValueChange={(next) =>
                        void handleUpdateQuietHours({ allowApprovals: next }, true)
                      }
                      trackColor={{ false: palette.uiBorder, true: palette.accent }}
                    />
                  </View>

                  <Pressable
                    accessibilityRole="button"
                    disabled={pushBusy || !activeInstance}
                    onPress={() => void runPushSync()}
                    style={[styles.secondaryActionBtn, { backgroundColor: palette.card, borderColor: palette.accentBorder }]}
                  >
                    <Text style={[styles.secondaryActionText, { color: palette.accent }]}>
                      应用免打扰时段到服务器
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </>
          ) : null}
        </View>

        {/* Logged-in devices */}
        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
          <Text style={[styles.cardTitle, { color: palette.ink }]}>已登录设备会话</Text>
          {sessionsQuery.isLoading ? (
            <ActivityIndicator color={palette.accent} style={styles.inlineLoader} />
          ) : (sessionsQuery.data ?? []).length === 0 ? (
            <Text style={[styles.mutedHint, { color: palette.muted }]}>暂无活跃会话数据</Text>
          ) : (
            (sessionsQuery.data ?? []).map((sess) => {
              const label = sess.deviceName || `${sess.clientType} (${sess.platform})`;
              return (
                <View
                  key={sess.sessionId}
                  style={[
                    styles.sessionRow,
                    { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
                  ]}
                >
                  <View style={styles.flex}>
                    <View style={styles.sessionTop}>
                      <Text numberOfLines={1} style={[styles.sessionName, { color: palette.ink }]}>
                        {label}
                      </Text>
                      {sess.current ? (
                        <View style={[styles.currentBadge, { backgroundColor: palette.okBg }]}>
                          <Text style={[styles.currentText, { color: palette.ok }]}>当前设备</Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={[styles.sessionMeta, { color: palette.muted }]}>
                      {sess.clientType.toUpperCase()} · {sess.platform} · 到期{" "}
                      {new Date(sess.expiresAt).toLocaleDateString("zh-CN")}
                    </Text>
                  </View>
                  {!sess.current ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={revokingId === sess.sessionId}
                      onPress={() => handleRevokeSession(sess.sessionId, label)}
                      style={[
                        styles.revokeBtn,
                        {
                          backgroundColor: palette.btnDangerBg,
                          borderColor: palette.btnDangerBorder,
                        },
                      ]}
                    >
                      {revokingId === sess.sessionId ? (
                        <ActivityIndicator size="small" color={palette.btnDangerFg} />
                      ) : (
                        <Text style={[styles.revokeText, { color: palette.btnDangerFg }]}>吊销</Text>
                      )}
                    </Pressable>
                  ) : null}
                </View>
              );
            })
          )}
        </View>

        {/* Web Admin Boundary Notice */}
        <View style={[styles.card, { backgroundColor: palette.surfaceTint, borderColor: palette.accentBorder }]}>
          <View style={styles.cardHeaderRow}>
            <AppIcon name="server" size={18} color={palette.accentInk} />
            <Text style={[styles.cardTitle, { color: palette.accentInk, flex: 1 }]}>
              桌面 Web 运维管理边界
            </Text>
          </View>
          <Text style={[styles.mutedHint, { color: palette.ink }]}>
            签发 MCP 令牌、维护发送白名单策略、成员五级授权矩阵、Webhook 密钥以及全量审计检索仅在桌面 Web 控制台提供。
          </Text>
          {activeInstance ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => void openWebConsole()}
              style={[
                styles.webConsoleBtn,
                { backgroundColor: palette.card, borderColor: palette.accentBorder },
              ]}
            >
              <Text style={[styles.webConsoleText, { color: palette.accent }]}>
                在系统浏览器打开桌面控制台
              </Text>
              <AppIcon name="chevrons-right" size={16} color={palette.accent} />
            </Pressable>
          ) : null}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  content: { padding: 16, paddingBottom: 36, gap: 14 },
  screenTitle: { fontSize: 24, fontWeight: "800", letterSpacing: -0.3 },
  card: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 16,
    gap: 10,
  },
  cardHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  cardTitle: { fontSize: 16, fontWeight: "800" },
  smallBtn: {
    minHeight: 34,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  smallBtnText: { fontSize: 12, fontWeight: "700" },
  instanceRow: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  instanceTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  instanceName: { fontSize: 15, fontWeight: "700" },
  roleBadge: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  roleText: { fontSize: 11, fontWeight: "700" },
  instanceSub: { fontSize: 12, marginTop: 2 },
  instanceUrl: { fontSize: 11, fontFamily: MONO_FONT, marginTop: 2 },
  logoutBtn: {
    minHeight: 44,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    marginTop: 2,
  },
  logoutText: { fontSize: 14, fontWeight: "700" },
  inlineLoader: { alignSelf: "flex-start", marginVertical: 6 },
  summaryGrid: {
    flexDirection: "row",
    gap: 10,
  },
  summaryTile: {
    flex: 1,
    borderRadius: RADIUS.md,
    padding: 12,
    gap: 4,
  },
  summaryLabel: { fontSize: 11, fontWeight: "700" },
  summaryValue: { fontSize: 14, fontWeight: "800" },
  tabular: { fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  subLabel: { fontSize: 12, fontWeight: "700", marginTop: 4 },
  pillGroup: {
    flexDirection: "row",
    gap: 8,
  },
  choicePill: {
    flex: 1,
    minHeight: 40,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
  },
  choiceText: { fontSize: 12, fontWeight: "700" },
  switchRow: {
    borderTopWidth: 1,
    paddingTop: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  switchTitle: { fontSize: 14, fontWeight: "700" },
  switchSub: { fontSize: 12, lineHeight: 17, marginTop: 2 },
  sseStatusChip: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  sseStatusText: {
    fontSize: 11,
    fontWeight: "700",
  },
  modePanel: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  endpointInput: {
    minHeight: 44,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 13,
    fontFamily: MONO_FONT,
  },
  validationHint: {
    fontSize: 12,
    fontWeight: "600",
  },
  actionRow: {
    flexDirection: "row",
    gap: 8,
  },
  primaryActionBtn: {
    flex: 1,
    minHeight: 42,
    borderRadius: RADIUS.sm,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  primaryActionText: {
    fontSize: 13,
    fontWeight: "800",
  },
  secondaryActionBtn: {
    flex: 1,
    minHeight: 42,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  secondaryActionText: {
    fontSize: 13,
    fontWeight: "700",
  },
  noticeBanner: {
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  noticeText: {
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 17,
  },
  quietPanel: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  quietStepperRow: {
    flexDirection: "row",
    gap: 10,
  },
  quietBox: {
    flex: 1,
    gap: 6,
  },
  quietLabel: {
    fontSize: 11,
    fontWeight: "700",
  },
  stepperControls: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  stepBtn: {
    width: 34,
    height: 34,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  stepBtnText: {
    fontSize: 16,
    fontWeight: "800",
  },
  hourValue: {
    fontSize: 14,
    fontWeight: "800",
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  sessionRow: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  sessionTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  sessionName: { fontSize: 14, fontWeight: "700" },
  currentBadge: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  currentText: { fontSize: 11, fontWeight: "700" },
  sessionMeta: { fontSize: 12, marginTop: 2 },
  revokeBtn: {
    minHeight: 36,
    minWidth: 56,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  revokeText: { fontSize: 12, fontWeight: "700" },
  mutedHint: { fontSize: 13, lineHeight: 19 },
  webConsoleBtn: {
    minHeight: 44,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  webConsoleText: { fontSize: 14, fontWeight: "700" },
});
