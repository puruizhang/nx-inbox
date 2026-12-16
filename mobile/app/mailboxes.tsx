import React, { useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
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
import { mobileApi, type OAuthProviderKey } from "@/api/client";
import { computeCodeChallenge, generateCodeVerifier } from "@/auth/pkce";
import { AppIcon } from "@/components/AppIcon";
import { connectionStatusLabel, protocolLabel } from "@/mail/mail-utils";
import { useActiveInstance } from "@/state/app-store";
import { queryClient } from "@/state/query-client";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

interface UnifiedConnection {
  id: string;
  kind: "imap" | "oauth";
  address: string;
  provider: string;
  tenant?: string;
  status: string;
  enabled: boolean;
  lastError?: string | null;
  smtpConfigured?: boolean;
  signature?: string;
  signatureEnabled?: boolean;
}

const OAUTH_REDIRECT_URI = "nxinbox://oauth-complete";

export default function MailboxesScreen() {
  const palette = useTheme();
  const router = useRouter();
  const activeInstance = useActiveInstance();

  const [imapOpen, setImapOpen] = useState(false);
  const [host, setHost] = useState("");
  const [port, setPort] = useState("993");
  const [address, setAddress] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("");
  const [smtpUsername, setSmtpUsername] = useState("");
  const [imapSubmitting, setImapSubmitting] = useState(false);
  const [imapError, setImapError] = useState("");

  const [oauthBusyProvider, setOauthBusyProvider] = useState<OAuthProviderKey | null>(null);
  const [oauthError, setOauthError] = useState("");
  const [busyConnId, setBusyConnId] = useState<string | null>(null);
  const [editingSigConnId, setEditingSigConnId] = useState<string | null>(null);
  const [sigDraftText, setSigDraftText] = useState("");
  const [sigDraftEnabled, setSigDraftEnabled] = useState(true);
  const [sigSaving, setSigSaving] = useState(false);
  const [sigError, setSigError] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = (msg: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(msg);
    toastTimerRef.current = setTimeout(() => setToast(null), 2800);
  };

  const connectionsQuery = useQuery({
    queryKey: ["account-mailboxes", activeInstance?.id ?? "none"],
    enabled: Boolean(activeInstance),
    queryFn: async () => {
      if (!activeInstance) return { mailboxes: [], oauth: [] };
      return mobileApi.listAccountConnections(activeInstance.id);
    },
  });

  const oauthStatusQuery = useQuery({
    queryKey: ["oauth-status", activeInstance?.id ?? "none"],
    enabled: Boolean(activeInstance),
    queryFn: async () => {
      if (!activeInstance) return null;
      return mobileApi.getOAuthStatus(activeInstance.id);
    },
  });

  const unifiedConnections = useMemo<UnifiedConnection[]>(() => {
    const data = connectionsQuery.data;
    if (!data) return [];
    const imapRows: UnifiedConnection[] = data.mailboxes.map((m) => ({
      id: m.id,
      kind: "imap",
      address: m.address,
      provider: m.provider || "imap",
      status: m.status,
      enabled: m.enabled,
      lastError: m.lastError,
      smtpConfigured: m.smtpConfigured,
      signature: m.signature,
      signatureEnabled: m.signatureEnabled,
    }));
    const oauthRows: UnifiedConnection[] = data.oauth.map((o) => ({
      id: o.id,
      kind: "oauth",
      address: o.address,
      provider: o.provider,
      tenant: o.tenant,
      status: o.status,
      enabled: o.enabled,
      lastError: o.lastError,
      signature: o.signature,
      signatureEnabled: o.signatureEnabled,
    }));
    return [...imapRows, ...oauthRows];
  }, [connectionsQuery.data]);

  const refreshAllMailboxQueries = async () => {
    await Promise.all([
      connectionsQuery.refetch(),
      oauthStatusQuery.refetch(),
      queryClient.invalidateQueries({ queryKey: ["mailboxes"] }),
      queryClient.invalidateQueries({ queryKey: ["inbox-headers"] }),
    ]);
  };

  const handleToggleEnabled = (conn: UnifiedConnection, nextEnabled: boolean) => {
    if (!activeInstance || busyConnId) return;
    const actionLabel = nextEnabled ? "启用" : "停用";
    Alert.alert(
      `确认${actionLabel}此邮箱连接？`,
      nextEnabled
        ? `启用后「${conn.address}」将恢复收信与 AI 草稿读取。`
        : `停用后「${conn.address}」将暂停读取，AI 工具无法访问该邮箱。`,
      [
        { text: "取消", style: "cancel" },
        {
          text: actionLabel,
          style: nextEnabled ? "default" : "destructive",
          onPress: () => {
            void (async () => {
              setBusyConnId(conn.id);
              try {
                await mobileApi.setConnectionEnabled(activeInstance.id, conn.id, nextEnabled);
                await refreshAllMailboxQueries();
                showToast(`已${actionLabel} ${conn.address}`);
              } catch (err) {
                Alert.alert("操作失败", err instanceof Error ? err.message : "请稍后重试");
              } finally {
                setBusyConnId(null);
              }
            })();
          },
        },
      ],
    );
  };

  const handleDeleteConnection = (conn: UnifiedConnection) => {
    if (!activeInstance || busyConnId) return;
    Alert.alert(
      "确认删除邮箱连接？",
      `删除后将清除「${conn.address}」在本实例的连接凭据，不会删除邮箱服务器上的历史邮件。`,
      [
        { text: "取消", style: "cancel" },
        {
          text: "确认删除",
          style: "destructive",
          onPress: () => {
            void (async () => {
              setBusyConnId(conn.id);
              try {
                await mobileApi.deleteConnection(activeInstance.id, conn.id);
                if (editingSigConnId === conn.id) {
                  setEditingSigConnId(null);
                  setSigError("");
                }
                await refreshAllMailboxQueries();
                showToast(`已移除 ${conn.address}`);
              } catch (err) {
                Alert.alert("删除失败", err instanceof Error ? err.message : "请稍后重试");
              } finally {
                setBusyConnId(null);
              }
            })();
          },
        },
      ],
    );
  };

  const handleToggleSignatureEditor = (conn: UnifiedConnection) => {
    if (sigSaving) return;
    if (editingSigConnId === conn.id) {
      setEditingSigConnId(null);
      setSigError("");
      return;
    }
    setEditingSigConnId(conn.id);
    setSigDraftText(conn.signature ?? "");
    setSigDraftEnabled(conn.signatureEnabled !== false);
    setSigError("");
  };

  const handleSaveSignature = async (conn: UnifiedConnection) => {
    if (!activeInstance || sigSaving) return;
    setSigError("");
    setSigSaving(true);
    try {
      const updated = await mobileApi.setMailboxSignature(activeInstance.id, conn.id, {
        signature: sigDraftText,
        enabled: sigDraftEnabled,
      });
      await refreshAllMailboxQueries();
      setEditingSigConnId(null);
      const hasText = Boolean(updated.signature.trim());
      showToast(
        !hasText
          ? `已清空 ${conn.address} 签名`
          : updated.signatureEnabled
            ? `已保存 ${conn.address} 签名`
            : `已保存 ${conn.address} 签名（当前已停用）`,
      );
    } catch (err) {
      setSigError(err instanceof Error ? err.message : "保存签名失败，请稍后重试");
    } finally {
      setSigSaving(false);
    }
  };

  const handleStartPkceOAuth = async (provider: OAuthProviderKey) => {
    if (!activeInstance || oauthBusyProvider) return;
    setOauthError("");
    setOauthBusyProvider(provider);
    try {
      const codeVerifier = generateCodeVerifier();
      const codeChallenge = computeCodeChallenge(codeVerifier);
      const started = await mobileApi.startMobileOAuth(
        activeInstance.id,
        provider,
        codeChallenge,
      );

      const authRes = await WebBrowser.openAuthSessionAsync(
        started.authorizeUrl,
        OAUTH_REDIRECT_URI,
      );

      if (authRes.type !== "success" || !authRes.url) {
        if (authRes.type !== "cancel" && authRes.type !== "dismiss") {
          setOauthError("OAuth 授权未完成，请重试");
        }
        return;
      }

      const parsedUrl = new URL(authRes.url);
      const outcome = parsedUrl.searchParams.get("oauth") ?? "";
      const handoff = parsedUrl.searchParams.get("handoff") ?? "";
      if (outcome !== "handoff" || !handoff) {
        setOauthError(
          outcome === "state_invalid"
            ? "授权状态校验已过期，请重新发起授权"
            : "OAuth 授权未能完成，请重试",
        );
        return;
      }

      const completed = await mobileApi.completeMobileOAuth(
        activeInstance.id,
        provider,
        handoff,
        codeVerifier,
      );
      await refreshAllMailboxQueries();
      showToast(`已成功连接 ${completed.address}`);
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : "OAuth 授权失败，请重试");
    } finally {
      setOauthBusyProvider(null);
    }
  };

  const handleConnectImap = async () => {
    if (!activeInstance || imapSubmitting) return;
    setImapError("");

    const trimmedHost = host.trim();
    const trimmedAddr = address.trim();
    const trimmedUser = username.trim() || trimmedAddr;
    const parsedPort = Number(port.trim() || "993");

    if (!trimmedHost || !trimmedAddr || !password) {
      setImapError("请填写 IMAP 主机、邮箱地址与密码/授权码");
      return;
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setImapError("IMAP 端口必须是 1-65535 的整数");
      return;
    }

    setImapSubmitting(true);
    try {
      const trimmedSmtpHost = smtpHost.trim();
      const result = await mobileApi.connectImapMailbox(activeInstance.id, {
        host: trimmedHost,
        port: parsedPort,
        username: trimmedUser,
        address: trimmedAddr,
        password,
        ...(trimmedSmtpHost
          ? {
              smtp_host: trimmedSmtpHost,
              smtp_port: smtpPort.trim() || "465",
              smtp_username: smtpUsername.trim() || trimmedUser,
            }
          : {}),
      });
      await refreshAllMailboxQueries();
      if (result.status === "error") {
        setImapError(result.message || "连接失败：IMAP 连接或认证未通过");
        return;
      }
      setHost("");
      setPort("993");
      setAddress("");
      setUsername("");
      setPassword("");
      setSmtpHost("");
      setSmtpPort("");
      setSmtpUsername("");
      setImapOpen(false);
      showToast(`已连接 ${result.address}`);
    } catch (err) {
      setImapError(err instanceof Error ? err.message : "连接 IMAP 失败");
    } finally {
      setImapSubmitting(false);
    }
  };

  const statusDotColor = (status: string, enabled: boolean) => {
    if (!enabled || status === "disabled") return palette.disabledFg;
    if (status === "needs_reauth") return palette.warn;
    if (status === "error") return palette.danger;
    return palette.ok;
  };

  const oauthCards: Array<{
    key: OAuthProviderKey;
    title: string;
    subtitle: string;
    configured?: boolean;
    missing?: string[];
  }> = [
    {
      key: "microsoft",
      title: "Microsoft 365",
      subtitle: `组织租户 (${oauthStatusQuery.data?.microsoft.tenant || "organizations"})`,
      configured: oauthStatusQuery.data?.microsoft.configured,
      missing: oauthStatusQuery.data?.microsoft.missing,
    },
    {
      key: "outlook",
      title: "Outlook.com",
      subtitle: "个人 Microsoft 账户 (consumers)",
      configured: oauthStatusQuery.data?.outlookPersonal.configured,
      missing: oauthStatusQuery.data?.outlookPersonal.missing,
    },
    {
      key: "google",
      title: "Google / Gmail",
      subtitle: "Google Workspace & 个人 Gmail",
      configured: oauthStatusQuery.data?.google.configured,
      missing: oauthStatusQuery.data?.google.missing,
    },
  ];

  const showImapForm = imapOpen || (!connectionsQuery.isLoading && unifiedConnections.length === 0);

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]} edges={["top"]}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        {/* Top Bar */}
        <View
          style={[
            styles.topBar,
            { backgroundColor: palette.card, borderBottomColor: palette.layoutBorder },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回"
            onPress={() => router.back()}
            style={styles.backBtn}
          >
            <AppIcon name="back" size={20} color={palette.ink} />
            <Text style={[styles.topTitle, { color: palette.ink }]}>管理邮箱连接</Text>
          </Pressable>
        </View>

        <ScrollView
          contentContainerStyle={styles.scrollBody}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              refreshing={connectionsQuery.isRefetching}
              onRefresh={() => void refreshAllMailboxQueries()}
              tintColor={palette.accent}
            />
          }
        >
          {/* Connected Mailboxes List */}
          <View
            style={[
              styles.card,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <Text style={[styles.cardTitle, { color: palette.ink }]}>已添加的邮箱连接</Text>

            {connectionsQuery.isLoading ? (
              <ActivityIndicator color={palette.accent} style={{ alignSelf: "flex-start" }} />
            ) : unifiedConnections.length === 0 ? (
              <Text style={[styles.emptyHint, { color: palette.muted }]}>
                暂无邮箱连接，可通过下方 OAuth PKCE 或 IMAP 表单添加。
              </Text>
            ) : (
              <View style={styles.listCol}>
                {unifiedConnections.map((conn) => {
                  const dotColor = statusDotColor(conn.status, conn.enabled);
                  const isBusy = busyConnId === conn.id;
                  const hasSignature = Boolean(conn.signature?.trim());
                  const signatureEnabled = conn.signatureEnabled !== false;
                  const isEditingSig = editingSigConnId === conn.id;
                  const reauthProvider: OAuthProviderKey | null =
                    conn.kind === "oauth"
                      ? conn.provider === "google"
                        ? "google"
                        : conn.tenant === "consumers"
                          ? "outlook"
                          : "microsoft"
                      : null;

                  return (
                    <View
                      key={conn.id}
                      style={[
                        styles.connCard,
                        {
                          backgroundColor: palette.surfaceSubtle,
                          borderColor:
                            conn.status === "error"
                              ? palette.dangerBorder
                              : conn.status === "needs_reauth"
                                ? palette.warnBorder
                                : palette.layoutBorder,
                        },
                      ]}
                    >
                      <View style={styles.connTop}>
                        <View style={[styles.healthDot, { backgroundColor: dotColor }]} />
                        <View style={styles.flex}>
                          <Text numberOfLines={1} style={[styles.connAddr, { color: palette.ink }]}>
                            {conn.address}
                          </Text>
                          <View style={styles.connMetaRow}>
                            <View
                              style={[
                                styles.protoBadge,
                                { backgroundColor: palette.card, borderColor: palette.layoutBorder },
                              ]}
                            >
                              <Text style={[styles.protoText, { color: palette.accentInk }]}>
                                {protocolLabel(conn.provider, conn.tenant)}
                              </Text>
                            </View>
                            <Text style={[styles.connStatusText, { color: palette.muted }]}>
                              {connectionStatusLabel(conn.status, conn.enabled)}
                            </Text>
                            {conn.kind === "imap" ? (
                              <Text style={[styles.connStatusText, { color: palette.muted }]}>
                                · {conn.smtpConfigured ? "SMTP 已配" : "仅收信"}
                              </Text>
                            ) : null}
                            {hasSignature ? (
                              <Text
                                style={[
                                  styles.connStatusText,
                                  { color: signatureEnabled ? palette.accentInk : palette.muted },
                                ]}
                              >
                                · {signatureEnabled ? "已配签名" : "签名已停用"}
                              </Text>
                            ) : null}
                          </View>
                        </View>
                        <Switch
                          value={conn.enabled}
                          disabled={isBusy}
                          onValueChange={(next) => handleToggleEnabled(conn, next)}
                          trackColor={{ false: palette.uiBorder, true: palette.accent }}
                        />
                      </View>

                      {conn.lastError ? (
                        <Text style={[styles.connErrorText, { color: palette.danger }]}>
                          {conn.lastError}
                        </Text>
                      ) : null}

                      <View style={styles.connActions}>
                        <View style={styles.connActionsLeft}>
                          <Pressable
                            accessibilityRole="button"
                            disabled={isBusy || sigSaving}
                            onPress={() => handleToggleSignatureEditor(conn)}
                            style={[
                              styles.sigBtn,
                              {
                                backgroundColor: isEditingSig
                                  ? palette.accentSelected
                                  : palette.btnSecondaryBg,
                                borderColor: isEditingSig
                                  ? palette.accentBorder
                                  : palette.btnSecondaryBorder,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.sigBtnText,
                                { color: isEditingSig ? palette.accentInk : palette.btnSecondaryFg },
                              ]}
                            >
                              {hasSignature ? "编辑签名" : "配置签名"}
                            </Text>
                            <AppIcon
                              name={isEditingSig ? "chevron-up" : "chevron-down"}
                              size={13}
                              color={isEditingSig ? palette.accentInk : palette.btnSecondaryFg}
                            />
                          </Pressable>

                          {conn.status === "needs_reauth" && reauthProvider ? (
                            <Pressable
                              accessibilityRole="button"
                              disabled={Boolean(oauthBusyProvider)}
                              onPress={() => void handleStartPkceOAuth(reauthProvider)}
                              style={[
                                styles.reauthBtn,
                                {
                                  backgroundColor: palette.warnBg,
                                  borderColor: palette.warnBorder,
                                },
                              ]}
                            >
                              <Text style={[styles.reauthText, { color: palette.warn }]}>
                                重新授权
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>

                        <Pressable
                          accessibilityRole="button"
                          disabled={isBusy || (sigSaving && isEditingSig)}
                          onPress={() => handleDeleteConnection(conn)}
                          style={[
                            styles.delBtn,
                            {
                              backgroundColor: palette.btnDangerBg,
                              borderColor: palette.btnDangerBorder,
                            },
                          ]}
                        >
                          {isBusy ? (
                            <ActivityIndicator size="small" color={palette.btnDangerFg} />
                          ) : (
                            <Text style={[styles.delBtnText, { color: palette.btnDangerFg }]}>
                              删除连接
                            </Text>
                          )}
                        </Pressable>
                      </View>

                      {isEditingSig ? (
                        <View
                          style={[
                            styles.sigEditorBox,
                            {
                              backgroundColor: palette.card,
                              borderColor: palette.layoutBorder,
                            },
                          ]}
                        >
                          <View style={styles.sigSwitchRow}>
                            <View style={styles.flex}>
                              <Text style={[styles.sigSwitchLabel, { color: palette.ink }]}>
                                默认附加到本邮箱草稿
                              </Text>
                              <Text style={[styles.sigHintText, { color: palette.muted }]}>
                                写信或回复时默认附在本次正文末尾
                              </Text>
                            </View>
                            <Switch
                              value={sigDraftEnabled}
                              disabled={sigSaving}
                              onValueChange={setSigDraftEnabled}
                              trackColor={{ false: palette.uiBorder, true: palette.accent }}
                            />
                          </View>

                          <TextInput
                            value={sigDraftText}
                            onChangeText={setSigDraftText}
                            editable={!sigSaving}
                            multiline
                            maxLength={2000}
                            textAlignVertical="top"
                            placeholder="输入本邮箱签名，回复时放在本次正文末尾"
                            placeholderTextColor={palette.disabledFg}
                            style={[
                              styles.sigInput,
                              {
                                color: palette.ink,
                                backgroundColor: palette.surfaceSubtle,
                                borderColor: palette.layoutBorder,
                              },
                            ]}
                          />

                          <View style={styles.sigMetaFooter}>
                            <Text style={[styles.sigCharCount, { color: palette.muted }]}>
                              {sigDraftText.length} / 2000
                            </Text>
                          </View>

                          {sigError ? (
                            <View
                              style={[
                                styles.errBanner,
                                { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
                              ]}
                            >
                              <Text style={[styles.errBannerText, { color: palette.danger }]}>
                                {sigError}
                              </Text>
                            </View>
                          ) : null}

                          <View style={styles.sigFooterBtns}>
                            <Pressable
                              accessibilityRole="button"
                              disabled={sigSaving}
                              onPress={() => {
                                setEditingSigConnId(null);
                                setSigError("");
                              }}
                              style={[
                                styles.sigCancelBtn,
                                {
                                  backgroundColor: palette.btnSecondaryBg,
                                  borderColor: palette.btnSecondaryBorder,
                                },
                              ]}
                            >
                              <Text style={[styles.sigCancelText, { color: palette.btnSecondaryFg }]}>
                                取消
                              </Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              disabled={sigSaving}
                              onPress={() => void handleSaveSignature(conn)}
                              style={[
                                styles.sigSaveBtn,
                                {
                                  backgroundColor: sigSaving ? palette.disabledBg : palette.accent,
                                },
                              ]}
                            >
                              {sigSaving ? (
                                <ActivityIndicator size="small" color={palette.accentPrimaryFg} />
                              ) : (
                                <Text style={[styles.sigSaveText, { color: palette.accentPrimaryFg }]}>
                                  保存签名
                                </Text>
                              )}
                            </Pressable>
                          </View>
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            )}
          </View>

          {/* PKCE OAuth Connect Card */}
          <View
            style={[
              styles.card,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <View style={styles.cardHeaderRow}>
              <Text style={[styles.cardTitle, { color: palette.ink }]}>OAuth 授权连接 (PKCE)</Text>
              <View style={[styles.pkceBadge, { backgroundColor: palette.accentSelected }]}>
                <Text style={[styles.pkceBadgeText, { color: palette.accentInk }]}>RFC 7636</Text>
              </View>
            </View>
            <Text style={[styles.subHint, { color: palette.muted }]}>
              使用设备系统浏览器完成授权后通过一次性 handoff 与 PKCE 校验安全交接，不将 OAuth 密钥下发至移动端。
            </Text>

            <View style={styles.oauthGrid}>
              {oauthCards.map((item) => {
                const busy = oauthBusyProvider === item.key;
                const unconfigured = item.configured === false;
                return (
                  <Pressable
                    key={item.key}
                    accessibilityRole="button"
                    disabled={Boolean(oauthBusyProvider)}
                    onPress={() => void handleStartPkceOAuth(item.key)}
                    style={[
                      styles.oauthCardBtn,
                      {
                        backgroundColor: unconfigured
                          ? palette.surfaceMuted
                          : palette.surfaceSubtle,
                        borderColor: palette.layoutBorder,
                      },
                    ]}
                  >
                    <View style={styles.flex}>
                      <Text style={[styles.oauthTitle, { color: palette.ink }]}>{item.title}</Text>
                      <Text style={[styles.oauthSub, { color: palette.muted }]}>
                        {unconfigured && item.missing?.length
                          ? `服务端未配置：缺少 ${item.missing.join("、")}`
                          : item.subtitle}
                      </Text>
                    </View>
                    {busy ? (
                      <ActivityIndicator size="small" color={palette.accent} />
                    ) : (
                      <AppIcon name="chevron-right" size={18} color={palette.accent} />
                    )}
                  </Pressable>
                );
              })}
            </View>

            {oauthError ? (
              <View
                style={[
                  styles.errBanner,
                  { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
                ]}
              >
                <Text style={[styles.errBannerText, { color: palette.danger }]}>{oauthError}</Text>
              </View>
            ) : null}
          </View>

          {/* Collapsible IMAP + Optional SMTP Card */}
          <View
            style={[
              styles.card,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <Pressable
              accessibilityRole="button"
              onPress={() => setImapOpen((v) => !v)}
              style={styles.cardHeaderRow}
            >
              <View style={styles.imapTitleWrap}>
                <AppIcon name="server" size={17} color={palette.accent} />
                <Text style={[styles.cardTitle, { color: palette.ink }]}>连接 IMAP / SMTP 邮箱</Text>
              </View>
              <AppIcon
                name={showImapForm ? "chevron-up" : "chevron-down"}
                size={18}
                color={palette.muted}
              />
            </Pressable>

            {showImapForm ? (
              <View style={styles.imapForm}>
                <View style={styles.rowTwo}>
                  <View style={styles.colHost}>
                    <Text style={[styles.inputLabel, { color: palette.muted }]}>IMAP 主机 *</Text>
                    <TextInput
                      value={host}
                      onChangeText={setHost}
                      placeholder="imap.example.com"
                      placeholderTextColor={palette.disabledFg}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={[
                        styles.input,
                        {
                          color: palette.ink,
                          backgroundColor: palette.surfaceSubtle,
                          borderColor: palette.layoutBorder,
                        },
                      ]}
                    />
                  </View>
                  <View style={styles.colPort}>
                    <Text style={[styles.inputLabel, { color: palette.muted }]}>端口 *</Text>
                    <TextInput
                      value={port}
                      onChangeText={setPort}
                      keyboardType="number-pad"
                      style={[
                        styles.input,
                        {
                          color: palette.ink,
                          backgroundColor: palette.surfaceSubtle,
                          borderColor: palette.layoutBorder,
                          fontFamily: MONO_FONT,
                        },
                      ]}
                    />
                  </View>
                </View>

                <View style={styles.fieldGroup}>
                  <Text style={[styles.inputLabel, { color: palette.muted }]}>邮箱地址 *</Text>
                  <TextInput
                    value={address}
                    onChangeText={setAddress}
                    placeholder="you@example.com"
                    placeholderTextColor={palette.disabledFg}
                    autoCapitalize="none"
                    keyboardType="email-address"
                    style={[
                      styles.input,
                      {
                        color: palette.ink,
                        backgroundColor: palette.surfaceSubtle,
                        borderColor: palette.layoutBorder,
                      },
                    ]}
                  />
                </View>

                <View style={styles.fieldGroup}>
                  <Text style={[styles.inputLabel, { color: palette.muted }]}>
                    用户名（留空默认同邮箱地址）
                  </Text>
                  <TextInput
                    value={username}
                    onChangeText={setUsername}
                    placeholder="you@example.com"
                    placeholderTextColor={palette.disabledFg}
                    autoCapitalize="none"
                    style={[
                      styles.input,
                      {
                        color: palette.ink,
                        backgroundColor: palette.surfaceSubtle,
                        borderColor: palette.layoutBorder,
                      },
                    ]}
                  />
                </View>

                <View style={styles.fieldGroup}>
                  <Text style={[styles.inputLabel, { color: palette.muted }]}>
                    密码 / 应用授权码 *
                  </Text>
                  <View
                    style={[
                      styles.passWrap,
                      {
                        backgroundColor: palette.surfaceSubtle,
                        borderColor: palette.layoutBorder,
                      },
                    ]}
                  >
                    <TextInput
                      value={password}
                      onChangeText={setPassword}
                      secureTextEntry={!showPassword}
                      placeholder="QQ / 163 邮箱请使用授权码"
                      placeholderTextColor={palette.disabledFg}
                      style={[styles.passInput, { color: palette.ink }]}
                    />
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setShowPassword((v) => !v)}
                    >
                      <AppIcon
                        name={showPassword ? "eye-off" : "eye"}
                        size={17}
                        color={palette.muted}
                      />
                    </Pressable>
                  </View>
                </View>

                <View style={[styles.divider, { backgroundColor: palette.layoutBorder }]} />
                <Text style={[styles.smtpSectionLabel, { color: palette.muted }]}>
                  可选 SMTP 发信配置（填写后确认闸门可真发）
                </Text>

                <View style={styles.rowTwo}>
                  <View style={styles.colHost}>
                    <Text style={[styles.inputLabel, { color: palette.muted }]}>SMTP 主机</Text>
                    <TextInput
                      value={smtpHost}
                      onChangeText={setSmtpHost}
                      placeholder="smtp.example.com"
                      placeholderTextColor={palette.disabledFg}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={[
                        styles.input,
                        {
                          color: palette.ink,
                          backgroundColor: palette.surfaceSubtle,
                          borderColor: palette.layoutBorder,
                        },
                      ]}
                    />
                  </View>
                  <View style={styles.colPort}>
                    <Text style={[styles.inputLabel, { color: palette.muted }]}>SMTP 端口</Text>
                    <TextInput
                      value={smtpPort}
                      onChangeText={setSmtpPort}
                      placeholder="465"
                      placeholderTextColor={palette.disabledFg}
                      keyboardType="number-pad"
                      style={[
                        styles.input,
                        {
                          color: palette.ink,
                          backgroundColor: palette.surfaceSubtle,
                          borderColor: palette.layoutBorder,
                          fontFamily: MONO_FONT,
                        },
                      ]}
                    />
                  </View>
                </View>

                <View style={styles.fieldGroup}>
                  <Text style={[styles.inputLabel, { color: palette.muted }]}>
                    SMTP 用户名（可选，默认同 IMAP 用户名）
                  </Text>
                  <TextInput
                    value={smtpUsername}
                    onChangeText={setSmtpUsername}
                    autoCapitalize="none"
                    style={[
                      styles.input,
                      {
                        color: palette.ink,
                        backgroundColor: palette.surfaceSubtle,
                        borderColor: palette.layoutBorder,
                      },
                    ]}
                  />
                </View>

                {imapError ? (
                  <View
                    style={[
                      styles.errBanner,
                      { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
                    ]}
                  >
                    <Text style={[styles.errBannerText, { color: palette.danger }]}>
                      {imapError}
                    </Text>
                    <Text style={[styles.errHint, { color: palette.muted }]}>
                      提示：QQ / 163 邮箱请使用专用授权码而非网页密码，端口常用 993。
                    </Text>
                  </View>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  disabled={imapSubmitting}
                  onPress={() => void handleConnectImap()}
                  style={[styles.connectBtn, { backgroundColor: palette.accent }]}
                >
                  {imapSubmitting ? (
                    <ActivityIndicator size="small" color={palette.accentPrimaryFg} />
                  ) : (
                    <Text style={[styles.connectBtnText, { color: palette.accentPrimaryFg }]}>
                      验证并保存连接
                    </Text>
                  )}
                </Pressable>
              </View>
            ) : null}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      {toast ? (
        <View style={[styles.toast, { backgroundColor: palette.ink }]}>
          <Text style={styles.toastText}>{toast}</Text>
        </View>
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  topBar: {
    minHeight: 52,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    flexDirection: "row",
    alignItems: "center",
  },
  backBtn: {
    minHeight: 40,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  topTitle: {
    fontSize: 17,
    fontWeight: "800",
  },
  scrollBody: {
    padding: 14,
    paddingBottom: 36,
    gap: 14,
  },
  card: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  cardHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "800",
  },
  emptyHint: {
    fontSize: 13,
    lineHeight: 19,
  },
  listCol: {
    gap: 10,
  },
  connCard: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  connTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  healthDot: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
  },
  connAddr: {
    fontSize: 14,
    fontWeight: "700",
  },
  connMetaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    marginTop: 4,
  },
  protoBadge: {
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 7,
    paddingVertical: 1,
  },
  protoText: {
    fontSize: 11,
    fontWeight: "700",
  },
  connStatusText: {
    fontSize: 11,
    fontWeight: "600",
  },
  connErrorText: {
    fontSize: 12,
    lineHeight: 17,
  },
  connActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  connActionsLeft: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  sigBtn: {
    minHeight: 34,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  sigBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  sigEditorBox: {
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    padding: 10,
    gap: 8,
    marginTop: 2,
  },
  sigSwitchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  sigSwitchLabel: {
    fontSize: 13,
    fontWeight: "700",
  },
  sigHintText: {
    fontSize: 11,
    marginTop: 2,
  },
  sigInput: {
    minHeight: 88,
    maxHeight: 160,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
    lineHeight: 19,
  },
  sigMetaFooter: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  sigCharCount: {
    fontSize: 11,
    fontFamily: MONO_FONT,
  },
  sigFooterBtns: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
  sigCancelBtn: {
    minHeight: 36,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  sigCancelText: {
    fontSize: 13,
    fontWeight: "700",
  },
  sigSaveBtn: {
    minHeight: 36,
    borderRadius: RADIUS.sm,
    paddingHorizontal: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  sigSaveText: {
    fontSize: 13,
    fontWeight: "800",
  },
  reauthBtn: {
    minHeight: 34,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    justifyContent: "center",
  },
  reauthText: {
    fontSize: 12,
    fontWeight: "700",
  },
  delBtn: {
    minHeight: 34,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  delBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  pkceBadge: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  pkceBadgeText: {
    fontSize: 11,
    fontWeight: "800",
    fontFamily: MONO_FONT,
  },
  subHint: {
    fontSize: 12,
    lineHeight: 17,
  },
  oauthGrid: {
    gap: 8,
  },
  oauthCardBtn: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  oauthTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  oauthSub: {
    fontSize: 12,
    marginTop: 2,
  },
  imapTitleWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  imapForm: {
    gap: 10,
    marginTop: 4,
  },
  rowTwo: {
    flexDirection: "row",
    gap: 10,
  },
  colHost: {
    flex: 2,
    gap: 4,
  },
  colPort: {
    flex: 1,
    gap: 4,
  },
  fieldGroup: {
    gap: 4,
  },
  inputLabel: {
    fontSize: 12,
    fontWeight: "700",
  },
  input: {
    minHeight: 42,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 11,
    fontSize: 14,
  },
  passWrap: {
    minHeight: 42,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 11,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  passInput: {
    flex: 1,
    fontSize: 14,
  },
  divider: {
    height: 1,
    marginVertical: 4,
  },
  smtpSectionLabel: {
    fontSize: 12,
    fontWeight: "700",
  },
  errBanner: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 10,
    gap: 4,
  },
  errBannerText: {
    fontSize: 13,
    fontWeight: "700",
  },
  errHint: {
    fontSize: 12,
    lineHeight: 17,
  },
  connectBtn: {
    minHeight: 46,
    borderRadius: RADIUS.md,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  connectBtnText: {
    fontSize: 14,
    fontWeight: "800",
  },
  toast: {
    position: "absolute",
    bottom: 24,
    alignSelf: "center",
    borderRadius: RADIUS.pill,
    paddingHorizontal: 16,
    paddingVertical: 10,
    elevation: 4,
  },
  toastText: {
    color: "#ffffff",
    fontSize: 13,
    fontWeight: "700",
  },
});
