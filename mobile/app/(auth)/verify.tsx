import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { ApiError, mobileAuthApi, probeServer } from "@/api/client";
import { AppIcon } from "@/components/AppIcon";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

export default function VerifyScreen() {
  const palette = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ baseUrl?: string; email?: string }>();

  const [baseUrl, setBaseUrl] = useState(params.baseUrl ?? "");
  const [email, setEmail] = useState(params.email ?? "");
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [retryCountdown, setRetryCountdown] = useState(0);

  useEffect(() => {
    if (retryCountdown <= 0) return;
    const t = setInterval(() => setRetryCountdown((s) => (s <= 1 ? 0 : s - 1)), 1000);
    return () => clearInterval(t);
  }, [retryCountdown]);

  const handleVerify = async () => {
    if (submitting || retryCountdown > 0) return;
    setError("");
    if (!baseUrl.trim() || !email.trim() || !code.trim()) {
      setError("请填写服务器地址、邮箱和验证码");
      return;
    }
    setSubmitting(true);
    try {
      const info = await probeServer(baseUrl, false);
      await mobileAuthApi.verify(info.baseUrl, email.trim().toLowerCase(), code.trim());
      router.replace({
        pathname: "/(auth)/login",
        params: { serverUrl: info.baseUrl, email: email.trim().toLowerCase() },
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
