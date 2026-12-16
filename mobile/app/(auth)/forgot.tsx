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
import { ApiError, mobileAuthApi, probeServer } from "@/api/client";
import { AppIcon } from "@/components/AppIcon";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

export default function ForgotPasswordScreen() {
  const palette = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ baseUrl?: string; allowInsecureLan?: string }>();

  const [baseUrl, setBaseUrl] = useState(params.baseUrl ?? "");
  const [allowInsecureLan, setAllowInsecureLan] = useState(
    params.allowInsecureLan === "1" || /^http:\/\//i.test(params.baseUrl ?? ""),
  );
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [step, setStep] = useState<"request" | "reset">("request");
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [retryCountdown, setRetryCountdown] = useState(0);

  useEffect(() => {
    if (retryCountdown <= 0) return;
    const t = setInterval(() => setRetryCountdown((s) => (s <= 1 ? 0 : s - 1)), 1000);
    return () => clearInterval(t);
  }, [retryCountdown]);

  const handleRequestCode = async () => {
    if (submitting || retryCountdown > 0) return;
    setError("");
    setMessage("");
    if (!baseUrl.trim() || !email.trim()) {
      setError("请填写实例地址和注册邮箱");
      return;
    }
    setSubmitting(true);
    try {
      const info = await probeServer(baseUrl, allowInsecureLan);
      const res = await mobileAuthApi.forgot(info.baseUrl, email.trim().toLowerCase());
      setBaseUrl(info.baseUrl);
      setMessage(res.message ?? "如果该邮箱已注册，重置验证码已发送");
      setStep("reset");
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setRetryCountdown(err.retryAfterSec ?? 60);
      }
      setError(err instanceof Error ? err.message : "发送重置指引失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleReset = async () => {
    if (submitting || retryCountdown > 0) return;
    setError("");
    if (!code.trim() || newPassword.length < 8) {
      setError("请输入验证码与至少 8 位的新密码");
      return;
    }
    setSubmitting(true);
    try {
      const info = await probeServer(baseUrl, allowInsecureLan);
      await mobileAuthApi.reset(info.baseUrl, email.trim().toLowerCase(), code.trim(), newPassword);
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
      setError(err instanceof Error ? err.message : "重置密码失败");
    } finally {
      setSubmitting(false);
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
          <Text style={[styles.backText, { color: palette.ink }]}>返回登录</Text>
        </Pressable>

        <Text style={[styles.title, { color: palette.ink }]}>重置账号密码</Text>
        <Text style={[styles.subtitle, { color: palette.muted }]}>
          重置密码后，该账号下所有桌面 Web 与移动端会话将立即吊销。
        </Text>

        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
          <Text style={[styles.label, { color: palette.ink }]}>实例地址</Text>
          <TextInput
            value={baseUrl}
            onChangeText={setBaseUrl}
            placeholder="https://mail.example.com"
            placeholderTextColor={palette.disabledFg}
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

          <Text style={[styles.label, { color: palette.ink }]}>账号邮箱</Text>
          <TextInput
            value={email}
            onChangeText={setEmail}
            placeholder="you@example.com"
            placeholderTextColor={palette.disabledFg}
            autoCapitalize="none"
            keyboardType="email-address"
            style={[
              styles.input,
              { color: palette.ink, backgroundColor: palette.surfaceSubtle, borderColor: palette.uiBorder },
            ]}
          />

          {step === "reset" ? (
            <>
              <Text style={[styles.label, { color: palette.ink }]}>重置验证码</Text>
              <TextInput
                value={code}
                onChangeText={setCode}
                placeholder="6 位验证码"
                placeholderTextColor={palette.disabledFg}
                keyboardType="number-pad"
                style={[
                  styles.input,
                  styles.mono,
                  { color: palette.ink, backgroundColor: palette.surfaceSubtle, borderColor: palette.uiBorder },
                ]}
              />

              <Text style={[styles.label, { color: palette.ink }]}>新密码（至少 8 位）</Text>
              <TextInput
                value={newPassword}
                onChangeText={setNewPassword}
                placeholder="输入新密码"
                placeholderTextColor={palette.disabledFg}
                secureTextEntry
                style={[
                  styles.input,
                  { color: palette.ink, backgroundColor: palette.surfaceSubtle, borderColor: palette.uiBorder },
                ]}
              />
            </>
          ) : null}

          {message ? <Text style={[styles.okText, { color: palette.ok }]}>{message}</Text> : null}
          {error ? <Text style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}

          <Pressable
            accessibilityRole="button"
            disabled={submitting || retryCountdown > 0}
            onPress={() => void (step === "request" ? handleRequestCode() : handleReset())}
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
                {retryCountdown > 0
                  ? `请等待 ${retryCountdown}s`
                  : step === "request"
                    ? "发送重置验证码"
                    : "确认重置密码"}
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
});
