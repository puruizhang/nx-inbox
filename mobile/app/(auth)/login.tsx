import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from "expo-camera";
import { useLocalSearchParams, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import type { SessionId } from "@contract/index";
import {
  ApiError,
  mobileAuthApi,
  probeServer,
  type ProbedServerInfo,
} from "@/api/client";
import { parsePairingUri, type ParsedPairingPayload } from "@/api/url-and-gate-utils";
import { AppIcon } from "@/components/AppIcon";
import { useAppStore } from "@/state/app-store";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

type AuthMode = "qr" | "manual";

export default function LoginScreen() {
  const palette = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{
    pairUrl?: string;
    reason?: string;
    add?: string;
    serverUrl?: string;
    email?: string;
    allowInsecureLan?: string;
  }>();

  const instances = useAppStore((s) => s.instances);
  const sessionExpiredNotice = useAppStore((s) => s.sessionExpiredNotice);
  const lastExpiredServerUrl = useAppStore((s) => s.lastExpiredServerUrl);
  const lastExpiredAllowInsecureLan = useAppStore((s) => s.lastExpiredAllowInsecureLan);
  const registerAuthenticatedInstance = useAppStore((s) => s.registerAuthenticatedInstance);
  const setClockOffset = useAppStore((s) => s.setClockOffset);

  const initialServerUrl =
    params.serverUrl ?? (params.reason === "expired" && lastExpiredServerUrl ? lastExpiredServerUrl : "");
  const initialAllowLan =
    params.allowInsecureLan === "1" ||
    (!params.serverUrl && params.reason === "expired" && lastExpiredAllowInsecureLan);

  const [mode, setMode] = useState<AuthMode>("qr");
  const [permission, requestPermission] = useCameraPermissions();
  const [scanPaused, setScanPaused] = useState(false);
  const [manualPairInput, setManualPairInput] = useState("");
  const [showPairPaste, setShowPairPaste] = useState(false);
  const [pendingPair, setPendingPair] = useState<ParsedPairingPayload | null>(null);
  const [pairLanConfirmed, setPairLanConfirmed] = useState(false);
  const [pairSubmitting, setPairSubmitting] = useState(false);
  const [pairError, setPairError] = useState("");

  const [serverInput, setServerInput] = useState(initialServerUrl);
  const [allowInsecureLan, setAllowInsecureLan] = useState(initialAllowLan);
  const [probing, setProbing] = useState(false);
  const [probed, setProbed] = useState<ProbedServerInfo | null>(null);
  const [probeError, setProbeError] = useState("");

  const [email, setEmail] = useState(params.email ?? "");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [authError, setAuthError] = useState("");
  const [retryCountdown, setRetryCountdown] = useState(0);

  const lastHandledPairUrl = useRef<string | null>(null);

  useEffect(() => {
    if (params.pairUrl && params.pairUrl !== lastHandledPairUrl.current) {
      lastHandledPairUrl.current = params.pairUrl;
      setMode("qr");
      try {
        const parsed = parsePairingUri(params.pairUrl);
        setPendingPair(parsed);
        setPairLanConfirmed(false);
        setPairError("");
        setScanPaused(true);
      } catch (err) {
        setPairError(err instanceof Error ? err.message : "二维码链接无效");
      }
    }
  }, [params.pairUrl]);

  useEffect(() => {
    const nextLan =
      params.allowInsecureLan === "1" ||
      (!params.serverUrl && params.reason === "expired" && lastExpiredAllowInsecureLan);
    const targetUrl =
      params.serverUrl ?? (params.reason === "expired" ? lastExpiredServerUrl : null);
    if (params.allowInsecureLan !== undefined || params.reason === "expired") {
      setAllowInsecureLan(nextLan);
    }
    if (targetUrl) {
      setServerInput(targetUrl);
      setMode("manual");
      void handleProbe(targetUrl, nextLan);
    }
  }, [params.serverUrl, params.allowInsecureLan, params.reason]);

  useEffect(() => {
    if (retryCountdown <= 0) return;
    const timer = setInterval(() => {
      setRetryCountdown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [retryCountdown]);

  const handleBarcodeScanned = (result: BarcodeScanningResult) => {
    if (scanPaused || pendingPair) return;
    try {
      const parsed = parsePairingUri(result.data);
      setScanPaused(true);
      setPendingPair(parsed);
      setPairLanConfirmed(false);
      setPairError("");
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "无法识别此二维码");
    }
  };

  const handleParseManualPair = () => {
    try {
      const parsed = parsePairingUri(manualPairInput);
      setPendingPair(parsed);
      setPairLanConfirmed(false);
      setPairError("");
      setScanPaused(true);
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "配对链接无效");
    }
  };

  const confirmPairExchange = async () => {
    if (!pendingPair || pairSubmitting) return;
    if (pendingPair.isHttp && (!pendingPair.isPrivateLan || !pairLanConfirmed)) {
      setPairError(
        pendingPair.isPrivateLan
          ? "该实例使用局域网 HTTP，请先勾选下方风险确认后再继续"
          : "出于安全限制，非局域网实例必须使用 HTTPS",
      );
      return;
    }

    setPairSubmitting(true);
    setPairError("");
    try {
      const probedServer = await probeServer(pendingPair.serverBaseUrl, pairLanConfirmed);
      const auth = await mobileAuthApi.pairExchange(probedServer.baseUrl, pendingPair.code);
      const record = await registerAuthenticatedInstance({
        baseUrl: probedServer.baseUrl,
        publicBase: probedServer.publicBase,
        serverVersion: probedServer.version,
        userEmail: auth.user.email,
        role: auth.user.role,
        sessionId: auth.sessionId as SessionId,
        sessionToken: auth.sessionToken,
        tokenExpiresAt: auth.expiresAt,
        allowInsecureLan: pendingPair.isHttp && pairLanConfirmed,
      });
      setClockOffset(record.id, probedServer.clockOffsetMs);
      setPendingPair(null);
      router.replace("/");
    } catch (err) {
      if (err instanceof ApiError && err.status === 429 && err.retryAfterSec) {
        setRetryCountdown(err.retryAfterSec);
      }
      setPairError(err instanceof Error ? err.message : "扫码配对失败，请重试");
    } finally {
      setPairSubmitting(false);
    }
  };

  const handleProbe = async (raw = serverInput, lan = allowInsecureLan): Promise<ProbedServerInfo | null> => {
    if (!raw.trim()) {
      setProbed(null);
      setProbeError("");
      return null;
    }
    setProbing(true);
    setProbeError("");
    try {
      const info = await probeServer(raw, lan);
      setProbed(info);
      return info;
    } catch (err) {
      setProbed(null);
      setProbeError(err instanceof Error ? err.message : "探测服务器失败");
      return null;
    } finally {
      setProbing(false);
    }
  };

  const handleManualLogin = async () => {
    if (submitting || retryCountdown > 0) return;
    setAuthError("");
    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail || !password) {
      setAuthError("请填写邮箱和密码");
      return;
    }

    setSubmitting(true);
    try {
      const info = probed ?? (await handleProbe(serverInput, allowInsecureLan));
      if (!info) {
        setSubmitting(false);
        return;
      }
      const auth = await mobileAuthApi.login(info.baseUrl, trimmedEmail, password);
      const record = await registerAuthenticatedInstance({
        baseUrl: info.baseUrl,
        publicBase: info.publicBase,
        serverVersion: info.version,
        userEmail: auth.user.email,
        role: auth.user.role,
        sessionId: auth.sessionId as SessionId,
        sessionToken: auth.sessionToken,
        tokenExpiresAt: auth.expiresAt,
        allowInsecureLan,
      });
      setClockOffset(record.id, info.clockOffsetMs);
      router.replace("/");
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const waitSec = err.retryAfterSec ?? 60;
        setRetryCountdown(waitSec);
        setAuthError(`尝试次数过多，请等待 ${waitSec} 秒后重试`);
      } else {
        setAuthError(err instanceof Error ? err.message : "登录失败");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const canGoBackToApp = instances.length > 0 && params.add === "1";

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.flex}
      >
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.topRow}>
            {canGoBackToApp ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回"
                onPress={() => router.back()}
                style={[
                  styles.backPill,
                  { backgroundColor: palette.card, borderColor: palette.layoutBorder },
                ]}
              >
                <AppIcon name="back" size={18} color={palette.ink} />
                <Text style={[styles.backText, { color: palette.ink }]}>返回</Text>
              </Pressable>
            ) : (
              <View />
            )}
            <View style={[styles.versionPill, { backgroundColor: palette.accentSelected }]}>
              <Text style={[styles.versionText, { color: palette.accentInk }]}>v0.9.1 · Self-Hosted</Text>
            </View>
          </View>

          <View style={styles.hero}>
            <View style={[styles.logoBox, { backgroundColor: palette.accent }]}>
              <AppIcon name="shield" size={26} color={palette.accentPrimaryFg} />
            </View>
            <Text style={[styles.heroTitle, { color: palette.ink }]}>连接 Nx Inbox 实例</Text>
            <Text style={[styles.heroSub, { color: palette.muted }]}>
              移动端会话令牌仅写入系统安全钥匙串，草稿快照绝不落盘。
            </Text>
          </View>

          {params.reason === "expired" || (params.add !== "1" && Boolean(sessionExpiredNotice)) ? (
            <View
              style={[
                styles.noticeBanner,
                { backgroundColor: palette.warnBg, borderColor: palette.warnBorder },
              ]}
            >
              <AppIcon name="warn" size={18} color={palette.warn} />
              <Text style={[styles.noticeText, { color: palette.warn }]}>
                {sessionExpiredNotice || "当前实例登录会话已失效或已被远程吊销，请重新连接实例。"}
              </Text>
            </View>
          ) : null}

          <View
            style={[
              styles.segmented,
              { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
            ]}
          >
            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: mode === "qr" }}
              onPress={() => {
                setMode("qr");
                setScanPaused(false);
              }}
              style={[
                styles.segmentBtn,
                mode === "qr" && {
                  backgroundColor: palette.card,
                  borderColor: palette.accentBorder,
                  borderWidth: 1,
                },
              ]}
            >
              <AppIcon
                name="qr"
                size={16}
                color={mode === "qr" ? palette.accent : palette.muted}
              />
              <Text
                style={[
                  styles.segmentText,
                  { color: mode === "qr" ? palette.ink : palette.muted },
                ]}
              >
                扫码配对（推荐）
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: mode === "manual" }}
              onPress={() => setMode("manual")}
              style={[
                styles.segmentBtn,
                mode === "manual" && {
                  backgroundColor: palette.card,
                  borderColor: palette.accentBorder,
                  borderWidth: 1,
                },
              ]}
            >
              <AppIcon
                name="server"
                size={16}
                color={mode === "manual" ? palette.accent : palette.muted}
              />
              <Text
                style={[
                  styles.segmentText,
                  { color: mode === "manual" ? palette.ink : palette.muted },
                ]}
              >
                手动连接
              </Text>
            </Pressable>
          </View>

          {mode === "qr" ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.card, borderColor: palette.layoutBorder },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.ink }]}>
                扫描桌面 Web「设备配对」二维码
              </Text>
              <Text style={[styles.cardDesc, { color: palette.muted }]}>
                配对前会弹窗展示经过解析的主机名与子路径，由你核对后再交换会话令牌。
              </Text>

              {!permission ? (
                <View style={[styles.scannerPlaceholder, { backgroundColor: palette.surfaceSubtle }]}>
                  <ActivityIndicator color={palette.accent} />
                </View>
              ) : !permission.granted ? (
                <View
                  style={[
                    styles.scannerPlaceholder,
                    { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
                  ]}
                >
                  <AppIcon name="qr" size={32} color={palette.muted} />
                  <Text style={[styles.permissionText, { color: palette.muted }]}>
                    需要相机权限来扫描桌面端一次性配对二维码
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void requestPermission()}
                    style={[styles.primaryBtn, { backgroundColor: palette.accent }]}
                  >
                    <Text style={[styles.primaryBtnText, { color: palette.accentPrimaryFg }]}>
                      授权相机扫描
                    </Text>
                  </Pressable>
                </View>
              ) : (
                <View style={styles.cameraWrap}>
                  <CameraView
                    style={styles.camera}
                    facing="back"
                    barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                    onBarcodeScanned={scanPaused ? undefined : handleBarcodeScanned}
                  />
                  <View pointerEvents="none" style={styles.reticleOverlay}>
                    <View style={[styles.reticleBox, { borderColor: palette.accent }]} />
                  </View>
                </View>
              )}

              {pairError ? (
                <Text style={[styles.errorText, { color: palette.danger }]}>{pairError}</Text>
              ) : null}

              <Pressable
                accessibilityRole="button"
                onPress={() => setShowPairPaste((v) => !v)}
                style={styles.textLinkRow}
              >
                <Text style={[styles.linkText, { color: palette.accent }]}>
                  {showPairPaste ? "收起手动粘贴配对链接" : "无法扫码？粘贴 nxinbox://pair 链接"}
                </Text>
              </Pressable>

              {showPairPaste ? (
                <View style={styles.pasteBox}>
                  <TextInput
                    value={manualPairInput}
                    onChangeText={setManualPairInput}
                    placeholder="nxinbox://pair?server=https://...&code=..."
                    placeholderTextColor={palette.disabledFg}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.input,
                      styles.monoInput,
                      {
                        color: palette.ink,
                        backgroundColor: palette.surfaceSubtle,
                        borderColor: palette.uiBorder,
                      },
                    ]}
                  />
                  <Pressable
                    accessibilityRole="button"
                    onPress={handleParseManualPair}
                    style={[
                      styles.secondaryBtn,
                      {
                        backgroundColor: palette.btnSecondaryBg,
                        borderColor: palette.btnSecondaryBorder,
                      },
                    ]}
                  >
                    <Text style={[styles.secondaryBtnText, { color: palette.btnSecondaryFg }]}>
                      解析并核对配对信息
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ) : (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.card, borderColor: palette.layoutBorder },
              ]}
            >
              <Text style={[styles.fieldLabel, { color: palette.ink }]}>实例地址（支持子路径）</Text>
              <View style={styles.probeRow}>
                <TextInput
                  value={serverInput}
                  onChangeText={(text) => {
                    setServerInput(text);
                    setProbed(null);
                    setProbeError("");
                  }}
                  onBlur={() => void handleProbe(serverInput, allowInsecureLan)}
                  placeholder="https://mail.example.com/nx-inbox"
                  placeholderTextColor={palette.disabledFg}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  style={[
                    styles.input,
                    styles.flex,
                    {
                      color: palette.ink,
                      backgroundColor: palette.surfaceSubtle,
                      borderColor: palette.uiBorder,
                    },
                  ]}
                />
                <Pressable
                  accessibilityRole="button"
                  disabled={probing}
                  onPress={() => void handleProbe(serverInput, allowInsecureLan)}
                  style={[
                    styles.probeBtn,
                    {
                      backgroundColor: palette.btnSecondaryBg,
                      borderColor: palette.btnSecondaryBorder,
                    },
                  ]}
                >
                  {probing ? (
                    <ActivityIndicator size="small" color={palette.accent} />
                  ) : (
                    <Text style={[styles.probeBtnText, { color: palette.btnSecondaryFg }]}>探测</Text>
                  )}
                </Pressable>
              </View>

              {probed ? (
                <View
                  style={[
                    styles.probeBadge,
                    { backgroundColor: palette.okBg, borderColor: palette.okBorder },
                  ]}
                >
                  <AppIcon name="check" size={14} color={palette.ok} />
                  <Text style={[styles.probeBadgeText, { color: palette.ok }]}>
                    {`v${probed.version} · ${probed.publicBase || "/"} · API v${probed.mobileApiVersion}`}
                  </Text>
                </View>
              ) : null}

              {probeError ? (
                <Text style={[styles.errorText, { color: palette.danger }]}>{probeError}</Text>
              ) : null}

              <View
                style={[
                  styles.lanRow,
                  { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
                ]}
              >
                <View style={styles.flex}>
                  <Text style={[styles.lanTitle, { color: palette.ink }]}>
                    允许局域网 HTTP（仅私网 / .ts.net）
                  </Text>
                  <Text style={[styles.lanSub, { color: palette.muted }]}>
                    公网域名仍强制 HTTPS，仅限内网自测或 Tailscale 使用
                  </Text>
                </View>
                <Switch
                  value={allowInsecureLan}
                  onValueChange={(next) => {
                    setAllowInsecureLan(next);
                    if (serverInput.trim()) void handleProbe(serverInput, next);
                  }}
                  trackColor={{ false: palette.uiBorder, true: palette.warn }}
                />
              </View>

              <Text style={[styles.fieldLabel, { color: palette.ink, marginTop: 8 }]}>登录邮箱</Text>
              <TextInput
                value={email}
                onChangeText={setEmail}
                placeholder="you@example.com"
                placeholderTextColor={palette.disabledFg}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                textContentType="emailAddress"
                style={[
                  styles.input,
                  {
                    color: palette.ink,
                    backgroundColor: palette.surfaceSubtle,
                    borderColor: palette.uiBorder,
                  },
                ]}
              />

              <Text style={[styles.fieldLabel, { color: palette.ink, marginTop: 6 }]}>密码</Text>
              <View style={styles.passwordWrap}>
                <TextInput
                  value={password}
                  onChangeText={setPassword}
                  placeholder="输入账号密码"
                  placeholderTextColor={palette.disabledFg}
                  secureTextEntry={!showPassword}
                  textContentType="password"
                  style={[
                    styles.input,
                    styles.flex,
                    {
                      color: palette.ink,
                      backgroundColor: palette.surfaceSubtle,
                      borderColor: palette.uiBorder,
                      paddingRight: 44,
                    },
                  ]}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={showPassword ? "隐藏密码" : "显示密码"}
                  onPress={() => setShowPassword((v) => !v)}
                  style={styles.eyeBtn}
                >
                  <AppIcon name={showPassword ? "eye-off" : "eye"} size={18} color={palette.muted} />
                </Pressable>
              </View>

              {authError ? (
                <Text style={[styles.errorText, { color: palette.danger }]}>{authError}</Text>
              ) : null}

              <Pressable
                accessibilityRole="button"
                disabled={submitting || retryCountdown > 0}
                onPress={() => void handleManualLogin()}
                style={[
                  styles.primaryBtn,
                  {
                    backgroundColor:
                      submitting || retryCountdown > 0 ? palette.disabledBg : palette.accent,
                    marginTop: 10,
                  },
                ]}
              >
                {submitting ? (
                  <ActivityIndicator color={palette.accentPrimaryFg} size="small" />
                ) : (
                  <Text
                    style={[
                      styles.primaryBtnText,
                      {
                        color:
                          retryCountdown > 0 ? palette.disabledFg : palette.accentPrimaryFg,
                      },
                    ]}
                  >
                    {retryCountdown > 0
                      ? `请求受限，请等待 ${retryCountdown}s`
                      : "连接并登录实例"}
                  </Text>
                )}
              </Pressable>

              <View style={styles.authLinksRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    router.push({
                      pathname: "/(auth)/forgot",
                      params: {
                        baseUrl: probed?.baseUrl ?? serverInput,
                        allowInsecureLan: allowInsecureLan ? "1" : "0",
                      },
                    })
                  }
                >
                  <Text style={[styles.linkText, { color: palette.accent }]}>忘记密码 / 重置</Text>
                </Pressable>

                {probed?.authStatus.enabled ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      router.push({
                        pathname: "/(auth)/signup",
                        params: {
                          baseUrl: probed.baseUrl,
                          allowInsecureLan: allowInsecureLan ? "1" : "0",
                        },
                      })
                    }
                  >
                    <Text style={[styles.linkText, { color: palette.accent }]}>注册新账号</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>

      <Modal
        visible={Boolean(pendingPair)}
        transparent
        animationType="slide"
        onRequestClose={() => {
          if (!pairSubmitting) {
            setPendingPair(null);
            setScanPaused(false);
          }
        }}
      >
        <View style={[styles.modalOverlay, { backgroundColor: palette.overlay }]}>
          <View
            style={[
              styles.pairSheet,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <View style={styles.pairSheetHeader}>
              <AppIcon name="shield" size={22} color={palette.accent} />
              <Text style={[styles.pairSheetTitle, { color: palette.ink }]}>核对目标服务器后再配对</Text>
            </View>
            <Text style={[styles.pairSheetHint, { color: palette.muted }]}>
              配对请求将仅向下方已核实的主机与子路径发送一次性交换码：
            </Text>

            <View
              style={[
                styles.pairTargetBox,
                { backgroundColor: palette.surfaceSubtle, borderColor: palette.uiBorder },
              ]}
            >
              <View style={styles.pairTargetRow}>
                <Text style={[styles.pairTargetKey, { color: palette.muted }]}>目标主机</Text>
                <Text style={[styles.pairTargetVal, { color: palette.ink }]}>
                  {pendingPair?.hostLabel ?? ""}
                </Text>
              </View>
              <View style={styles.pairTargetRow}>
                <Text style={[styles.pairTargetKey, { color: palette.muted }]}>服务子路径</Text>
                <Text style={[styles.pairTargetVal, { color: palette.ink }]}>
                  {pendingPair?.subpathLabel ?? "/"}
                </Text>
              </View>
              <View style={styles.pairTargetRow}>
                <Text style={[styles.pairTargetKey, { color: palette.muted }]}>传输协议</Text>
                <Text
                  style={[
                    styles.pairTargetVal,
                    { color: pendingPair?.isHttp ? palette.warn : palette.ok },
                  ]}
                >
                  {pendingPair?.isHttp ? "HTTP（仅限内网）" : "HTTPS 加密"}
                </Text>
              </View>
            </View>

            {pendingPair?.isHttp ? (
              <View
                style={[
                  styles.lanRow,
                  { backgroundColor: palette.warnBg, borderColor: palette.warnBorder },
                ]}
              >
                <View style={styles.flex}>
                  <Text style={[styles.lanTitle, { color: palette.warn }]}>
                    确认信任此局域网 HTTP 实例
                  </Text>
                  <Text style={[styles.lanSub, { color: palette.muted }]}>
                    {pendingPair.isPrivateLan
                      ? "检测到私有网段地址，请确认处于可信局域网或 VPN"
                      : "公网地址不支持 HTTP 明文配对"}
                  </Text>
                </View>
                <Switch
                  value={pairLanConfirmed}
                  disabled={!pendingPair.isPrivateLan}
                  onValueChange={setPairLanConfirmed}
                  trackColor={{ false: palette.uiBorder, true: palette.warn }}
                />
              </View>
            ) : null}

            {pairError ? (
              <Text style={[styles.errorText, { color: palette.danger }]}>{pairError}</Text>
            ) : null}

            <View style={styles.pairSheetActions}>
              <Pressable
                accessibilityRole="button"
                disabled={pairSubmitting}
                onPress={() => {
                  setPendingPair(null);
                  setScanPaused(false);
                  setPairError("");
                }}
                style={[
                  styles.secondaryBtn,
                  styles.flex,
                  {
                    backgroundColor: palette.btnSecondaryBg,
                    borderColor: palette.btnSecondaryBorder,
                  },
                ]}
              >
                <Text style={[styles.secondaryBtnText, { color: palette.btnSecondaryFg }]}>取消</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={pairSubmitting}
                onPress={() => void confirmPairExchange()}
                style={[
                  styles.primaryBtn,
                  { flex: 1.4, backgroundColor: palette.accent },
                ]}
              >
                {pairSubmitting ? (
                  <ActivityIndicator size="small" color={palette.accentPrimaryFg} />
                ) : (
                  <Text style={[styles.primaryBtnText, { color: palette.accentPrimaryFg }]}>
                    确认并绑定设备
                  </Text>
                )}
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  scrollContent: {
    padding: 18,
    paddingBottom: 40,
    gap: 14,
  },
  topRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  backPill: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  backText: {
    fontSize: 14,
    fontWeight: "600",
  },
  versionPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: RADIUS.pill,
  },
  versionText: {
    fontSize: 12,
    fontWeight: "600",
    fontFamily: MONO_FONT,
  },
  hero: {
    alignItems: "flex-start",
    gap: 6,
    marginTop: 4,
  },
  logoBox: {
    width: 48,
    height: 48,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  heroTitle: {
    fontSize: 24,
    fontWeight: "800",
    letterSpacing: -0.3,
  },
  heroSub: {
    fontSize: 14,
    lineHeight: 20,
  },
  noticeBanner: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  noticeText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
  },
  segmented: {
    flexDirection: "row",
    padding: 4,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    gap: 4,
  },
  segmentBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: RADIUS.sm,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  segmentText: {
    fontSize: 14,
    fontWeight: "600",
  },
  card: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 16,
    gap: 10,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  cardDesc: {
    fontSize: 13,
    lineHeight: 18,
  },
  cameraWrap: {
    height: 260,
    borderRadius: RADIUS.md,
    overflow: "hidden",
    position: "relative",
    backgroundColor: "#041214",
  },
  camera: {
    flex: 1,
  },
  reticleOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
  },
  reticleBox: {
    width: 170,
    height: 170,
    borderRadius: 18,
    borderWidth: 2,
    backgroundColor: "transparent",
  },
  scannerPlaceholder: {
    height: 210,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
    gap: 12,
  },
  permissionText: {
    fontSize: 13,
    textAlign: "center",
    lineHeight: 18,
  },
  textLinkRow: {
    paddingVertical: 6,
    alignItems: "center",
  },
  linkText: {
    fontSize: 14,
    fontWeight: "600",
  },
  pasteBox: {
    gap: 8,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: "700",
  },
  probeRow: {
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
  },
  input: {
    minHeight: 46,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  monoInput: {
    fontFamily: MONO_FONT,
    fontSize: 13,
  },
  probeBtn: {
    minHeight: 46,
    minWidth: 64,
    paddingHorizontal: 14,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  probeBtnText: {
    fontSize: 14,
    fontWeight: "700",
  },
  probeBadge: {
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  probeBadgeText: {
    fontSize: 12,
    fontWeight: "700",
    fontFamily: MONO_FONT,
  },
  lanRow: {
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  lanTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  lanSub: {
    fontSize: 12,
    marginTop: 2,
  },
  passwordWrap: {
    flexDirection: "row",
    alignItems: "center",
    position: "relative",
  },
  eyeBtn: {
    position: "absolute",
    right: 4,
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtn: {
    minHeight: 48,
    borderRadius: RADIUS.md,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: "700",
  },
  secondaryBtn: {
    minHeight: 46,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
  },
  secondaryBtnText: {
    fontSize: 14,
    fontWeight: "700",
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
  },
  authLinksRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingTop: 6,
  },
  modalOverlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  pairSheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: 1,
    padding: 20,
    paddingBottom: 32,
    gap: 12,
  },
  pairSheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  pairSheetTitle: {
    fontSize: 18,
    fontWeight: "800",
  },
  pairSheetHint: {
    fontSize: 13,
    lineHeight: 18,
  },
  pairTargetBox: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  pairTargetRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  pairTargetKey: {
    fontSize: 13,
  },
  pairTargetVal: {
    fontSize: 13,
    fontWeight: "700",
    fontFamily: MONO_FONT,
  },
  pairSheetActions: {
    flexDirection: "row",
    gap: 10,
    marginTop: 4,
  },
});
