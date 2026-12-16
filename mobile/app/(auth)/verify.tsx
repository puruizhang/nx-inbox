import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { ApiError, mobileAuthApi, probeServer, resendVerificationCode } from "@/api/client";
import { AppIcon } from "@/components/AppIcon";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

export default function VerifyScreen() {
  const palette = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{
    baseUrl?: string;
    email?: string;
    allowInsecureLan?: string;
  }>();

  const [baseUrl, setBaseUrl] = useState(params.baseUrl ?? "");
  const [allowInsecureLan, setAllowInsecureLan] = useState(
    params.allowInsecureLan === "1" || /^http:\/\//i.test(params.baseUrl ?? ""),
  );
  const [email, setEmail] = useState(params.email ?? "");
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [retryCountdown, setRetryCountdown] = useState(0);

  useEffect(() => {
    if (retryCountdown <= 0) return;
    const t = setInterval(() => setRetryCountdown((s) => (s <= 1 ? 0 : s - 1)), 1000);
    return () => clearInterval(t);
  }, [retryCountdown]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setInterval(() => setResendCooldown((s) => (s <= 1 ? 0 : s - 1)), 1000);
    return () => clearInterval(t);
  }, [resendCooldown]);

  const handleVerify = async () => {
    if (submitting || retryCountdown > 0) return;
    setError("");
    setNotice("");
    if (!baseUrl.trim() || !email.trim() || !code.trim()) {
      setError("请填写服务器地址、邮箱和验证码");
      return;
    }
    setSubmitting(true);
    try {
      const info = await probeServer(baseUrl, allowInsecureLan);
      await mobileAuthApi.verify(info.baseUrl, email.trim().toLowerCase(), code.trim());
      router.replace({
        pathname: "/(auth)/login",
        params: {
          serverUrl: info.baseUrl,
          email: email.trim().toLowerCase(),
          allowInsecureLan: allowInsecureLan || /^http:\/\//i.test(info.baseUrl) ? "1" : "0",
        },
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setRetryCountdown(err.retryAfterSec ?? 60);
      }
      setError(err instanceof Error ? err.message : "验证失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    if (resending || submitting || resendCooldown > 0 || retryCountdown > 0) return;
    setError("");
    setNotice("");
    if (!baseUrl.trim() || !email.trim()) {
      setError("请填写服务器地址和注册邮箱");
      return;
    }
    setResending(true);
    try {
      const info = await probeServer(baseUrl, allowInsecureLan);
      setBaseUrl(info.baseUrl);
      const res = await resendVerificationCode(info.baseUrl, email.trim().toLowerCase());
      setNotice(res.message ?? "验证码已重新发送，请查收邮箱");
      setResendCooldown(60);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const waitSec = err.retryAfterSec ?? 60;
        setResendCooldown(waitSec);
      }
      setError(err instanceof Error ? err.message : "重新发送验证码失败");
    } finally {
      setResending(false);
    }
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Pressable
          accessibilityRole="button"
          onPress={() => router.back()}
          style={[styles.backBtn, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}
        >
          <AppIcon name="back" size={18} color={palette.ink} />
          <Text style={[styles.backText, { color: palette.ink }]}>返回</Text>
        </Pressable>

        <Text style={[styles.title, { color: palette.ink }]}>验证注册邮箱</Text>
        <Text style={[styles.subtitle, { color: palette.muted }]}>
          输入发送到你邮箱的 6 位验证码，验证后即可连接移动端会话。
        </Text>

        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
          <Text style={[styles.label, { color: palette.ink }]}>实例地址</Text>
          <TextInput
            value={baseUrl}
            onChangeText={setBaseUrl}
            autoCapitalize="none"
            style={[
              styles.input,
              styles.mono,
              { color: palette.ink, backgroundColor: palette.surfaceSubtle, borderColor: palette.uiBorder },
            ]}
          />

          <View
            style={[
              styles.lanRow,
              { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
            ]}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.lanTitle, { color: palette.ink }]}>
                允许局域网 HTTP（仅私网 / .ts.net）
              </Text>
              <Text style={[styles.lanSub, { color: palette.muted }]}>
                公网域名仍强制 HTTPS，仅限内网自测或 Tailscale 使用
              </Text>
            </View>
            <Switch
              value={allowInsecureLan}
              onValueChange={setAllowInsecureLan}
              trackColor={{ false: palette.uiBorder, true: palette.warn }}
            />
          </View>

          <Text style={[styles.label, { color: palette.ink }]}>邮箱</Text>
          <TextInput
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            keyboardType="email-address"
            style={[
              styles.input,
              { color: palette.ink, backgroundColor: palette.surfaceSubtle, borderColor: palette.uiBorder },
            ]}
          />

          <Text style={[styles.label, { color: palette.ink }]}>验证码</Text>
          <TextInput
            value={code}
            onChangeText={setCode}
            placeholder="6 位数字验证码"
            placeholderTextColor={palette.disabledFg}
            keyboardType="number-pad"
            style={[
              styles.input,
              styles.mono,
              { color: palette.ink, backgroundColor: palette.surfaceSubtle, borderColor: palette.uiBorder },
            ]}
          />

          {notice ? <Text style={[styles.okText, { color: palette.ok }]}>{notice}</Text> : null}
          {error ? <Text style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}

          <Pressable
            accessibilityRole="button"
            disabled={submitting || retryCountdown > 0}
            onPress={() => void handleVerify()}
            style={[
              styles.submitBtn,
              {
                backgroundColor:
                  submitting || retryCountdown > 0 ? palette.disabledBg : palette.accent,
              },
            ]}
          >
            {submitting ? (
              <ActivityIndicator size="small" color={palette.accentPrimaryFg} />
            ) : (
              <Text
                style={[
                  styles.submitText,
                  { color: retryCountdown > 0 ? palette.disabledFg : palette.accentPrimaryFg },
                ]}
              >
                {retryCountdown > 0 ? `请等待 ${retryCountdown}s` : "完成邮箱验证"}
              </Text>
            )}
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={resending || submitting || resendCooldown > 0 || retryCountdown > 0}
            onPress={() => void handleResend()}
            style={[
              styles.resendBtn,
              {
                backgroundColor: palette.btnSecondaryBg,
                borderColor: palette.btnSecondaryBorder,
                opacity: resending || resendCooldown > 0 || retryCountdown > 0 ? 0.65 : 1,
              },
            ]}
          >
            {resending ? (
              <ActivityIndicator size="small" color={palette.btnSecondaryFg} />
            ) : (
              <Text style={[styles.resendText, { color: palette.btnSecondaryFg }]}>
                {resendCooldown > 0
                  ? `重新发送验证码 (${resendCooldown}s)`
                  : "重新发送验证码"}
              </Text>
            )}
          </Pressable>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  content: { padding: 18, gap: 12 },
  backBtn: {
    alignSelf: "flex-start",
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  backText: { fontSize: 14, fontWeight: "600" },
  title: { fontSize: 22, fontWeight: "800", marginTop: 4 },
  subtitle: { fontSize: 13, lineHeight: 18 },
  card: { borderRadius: RADIUS.lg, borderWidth: 1, padding: 16, gap: 10 },
  label: { fontSize: 13, fontWeight: "700" },
  input: {
    minHeight: 46,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  mono: { fontFamily: MONO_FONT, fontSize: 14 },
  lanRow: {
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  lanTitle: { fontSize: 13, fontWeight: "700" },
  lanSub: { fontSize: 12, marginTop: 2 },
  okText: { fontSize: 13, fontWeight: "600" },
  error: { fontSize: 13, fontWeight: "600" },
  submitBtn: {
    minHeight: 48,
    borderRadius: RADIUS.md,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4,
  },
  submitText: { fontSize: 15, fontWeight: "700" },
  resendBtn: {
    minHeight: 44,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  resendText: { fontSize: 14, fontWeight: "700" },
});
