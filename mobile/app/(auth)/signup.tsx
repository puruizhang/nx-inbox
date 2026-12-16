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

export default function SignupScreen() {
  const palette = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ baseUrl?: string; allowInsecureLan?: string }>();

  const [serverInput, setServerInput] = useState(params.baseUrl ?? "");
  const [allowInsecureLan, setAllowInsecureLan] = useState(
    params.allowInsecureLan === "1" || /^http:\/\//i.test(params.baseUrl ?? ""),
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [retryCountdown, setRetryCountdown] = useState(0);

  useEffect(() => {
    if (retryCountdown <= 0) return;
    const t = setInterval(() => setRetryCountdown((s) => (s <= 1 ? 0 : s - 1)), 1000);
    return () => clearInterval(t);
  }, [retryCountdown]);

  const handleSignup = async () => {
    if (submitting || retryCountdown > 0) return;
    setError("");
    if (!serverInput.trim() || !email.trim() || password.length < 8 || !acceptedTerms) {
      setError("请填写服务器地址、有效邮箱、至少 8 位密码并同意使用条款");
      return;
    }
    setSubmitting(true);
    try {
      const info = await probeServer(serverInput, allowInsecureLan);
      const res = await mobileAuthApi.signup(info.baseUrl, email.trim().toLowerCase(), password);
      const lanParam = allowInsecureLan || /^http:\/\//i.test(info.baseUrl) ? "1" : "0";
      if (res.requiresVerification) {
        router.replace({
          pathname: "/(auth)/verify",
          params: {
            baseUrl: info.baseUrl,
            email: email.trim().toLowerCase(),
            allowInsecureLan: lanParam,
          },
        });
      } else {
        router.replace({
          pathname: "/(auth)/login",
          params: {
            serverUrl: info.baseUrl,
            email: email.trim().toLowerCase(),
            allowInsecureLan: lanParam,
          },
        });
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setRetryCountdown(err.retryAfterSec ?? 60);
      }
      setError(err instanceof Error ? err.message : "注册失败");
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

        <Text style={[styles.title, { color: palette.ink }]}>注册 Nx Inbox 账号</Text>
        <Text style={[styles.subtitle, { color: palette.muted }]}>
          仅在目标实例 `/api/auth/status` 开放注册时可用。
        </Text>

        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
          <Text style={[styles.label, { color: palette.ink }]}>实例地址</Text>
          <TextInput
            value={serverInput}
            onChangeText={setServerInput}
            placeholder="https://mail.example.com"
            placeholderTextColor={palette.disabledFg}
            autoCapitalize="none"
            autoCorrect={false}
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
            placeholder="you@example.com"
            placeholderTextColor={palette.disabledFg}
            autoCapitalize="none"
            keyboardType="email-address"
            style={[
              styles.input,
              { color: palette.ink, backgroundColor: palette.surfaceSubtle, borderColor: palette.uiBorder },
            ]}
          />

          <Text style={[styles.label, { color: palette.ink }]}>密码（至少 8 位）</Text>
          <TextInput
            value={password}
            onChangeText={setPassword}
            placeholder="设置登录密码"
            placeholderTextColor={palette.disabledFg}
            secureTextEntry
            style={[
              styles.input,
              { color: palette.ink, backgroundColor: palette.surfaceSubtle, borderColor: palette.uiBorder },
            ]}
          />

          <View style={styles.termsRow}>
            <Switch
              value={acceptedTerms}
              onValueChange={setAcceptedTerms}
              trackColor={{ false: palette.uiBorder, true: palette.accent }}
            />
            <Text style={[styles.termsText, { color: palette.muted }]}>
              我已了解邮件外发始终由人工闸门最终确认
            </Text>
          </View>

          {error ? <Text style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}

          <Pressable
            accessibilityRole="button"
            disabled={submitting || retryCountdown > 0}
            onPress={() => void handleSignup()}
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
                {retryCountdown > 0 ? `请等待 ${retryCountdown}s` : "创建账号"}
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
  card: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 16,
    gap: 10,
  },
  label: { fontSize: 13, fontWeight: "700" },
  input: {
    minHeight: 46,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  mono: { fontFamily: MONO_FONT, fontSize: 13 },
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
  termsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 4,
  },
  termsText: { flex: 1, fontSize: 13 },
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
