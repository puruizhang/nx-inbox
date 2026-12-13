import React, { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { Redirect } from "expo-router";
import { mobileApi } from "@/api/client";
import { AppIcon } from "@/components/AppIcon";
import { useActiveInstance, useAppStore } from "@/state/app-store";
import { useTheme } from "@/theme/tokens";

export default function RootIndexScreen() {
  const palette = useTheme();
  const hydrated = useAppStore((s) => s.hydrated);
  const activeInstance = useActiveInstance();
  const [target, setTarget] = useState<"/(tabs)/gate" | "/(tabs)/inbox" | null>(null);

  useEffect(() => {
    if (!hydrated) return;
    if (!activeInstance) {
      setTarget(null);
      return;
    }

    let cancelled = false;
    const decideLanding = async () => {
      try {
        const timeoutPromise = new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), 1800),
        );
        const checkPromise = Promise.all([
          mobileApi.listDrafts(activeInstance.id, "prepared"),
          mobileApi.listApprovals(activeInstance.id, "pending"),
        ]).then(([mine, approvals]) => mine.drafts.length + approvals.drafts.length);

        const result = await Promise.race([checkPromise, timeoutPromise]);
        if (cancelled) return;
        if (result === "timeout") {
          setTarget("/(tabs)/gate");
          return;
        }
        setTarget(result > 0 ? "/(tabs)/gate" : "/(tabs)/inbox");
      } catch {
        if (!cancelled) {
          setTarget("/(tabs)/inbox");
        }
      }
    };

    void decideLanding();
    return () => {
      cancelled = true;
    };
  }, [hydrated, activeInstance]);

  if (!hydrated) {
    return (
      <View style={[styles.center, { backgroundColor: palette.bg }]}>
        <View style={[styles.badge, { backgroundColor: palette.accent }]}>
          <AppIcon name="shield" size={28} color={palette.accentPrimaryFg} />
        </View>
        <Text style={[styles.title, { color: palette.ink }]}>Nx Inbox</Text>
        <ActivityIndicator style={styles.spinner} color={palette.accent} />
      </View>
    );
  }

  if (!activeInstance) {
    return <Redirect href="/(auth)/login" />;
  }

  if (!target) {
    return (
      <View style={[styles.center, { backgroundColor: palette.bg }]}>
        <View style={[styles.badge, { backgroundColor: palette.accent }]}>
          <AppIcon name="shield" size={28} color={palette.accentPrimaryFg} />
        </View>
        <Text style={[styles.title, { color: palette.ink }]}>正在同步发信闸门…</Text>
        <Text style={[styles.subtitle, { color: palette.muted }]}>{activeInstance.label}</Text>
        <ActivityIndicator style={styles.spinner} color={palette.accent} />
      </View>
    );
  }

  return <Redirect href={target} />;
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  badge: {
    width: 64,
    height: 64,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 14,
  },
  title: {
    fontSize: 20,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 13,
    marginTop: 4,
  },
  spinner: {
    marginTop: 18,
  },
});
