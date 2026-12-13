import React, { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { SafeAreaView } from "react-native-safe-area-context";
import { mobileApi } from "@/api/client";
import { AppIcon } from "@/components/AppIcon";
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

  const switchInstance = useAppStore((s) => s.switchInstance);
  const logoutInstance = useAppStore((s) => s.logoutInstance);
  const setThemeMode = useAppStore((s) => s.setThemeMode);
  const setBiometricGateEnabled = useAppStore((s) => s.setBiometricGateEnabled);
  const setZeroBodyOnly = useAppStore((s) => s.setZeroBodyOnly);
  const setPushChannel = useAppStore((s) => s.setPushChannel);

  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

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
    { value: "foreground_sse", label: "仅前台 SSE" },
  ];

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
          <Text style={[styles.cardTitle, { color: palette.ink }]}>外观、生物识别与零正文隐私</Text>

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

          <View style={[styles.switchRow, { borderTopColor: palette.layoutBorder }]}>
            <View style={styles.flex}>
              <Text style={[styles.switchTitle, { color: palette.ink }]}>
                纯零正文推送（Zero-Body）
              </Text>
              <Text style={[styles.switchSub, { color: palette.muted }]}>
                开启后推送仅包含事件与 draftId，通知扩展绝不回源拉取主题预览
              </Text>
            </View>
            <Switch
              value={zeroBodyOnly}
              onValueChange={(next) => void setZeroBodyOnly(next)}
              trackColor={{ false: palette.uiBorder, true: palette.accent }}
            />
          </View>

          <Text style={[styles.subLabel, { color: palette.muted }]}>推送通道偏好</Text>
          <View style={styles.pillGroup}>
            {pushOptions.map((opt) => {
              const active = pushChannel === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: active }}
                  onPress={() => void setPushChannel(opt.value)}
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
