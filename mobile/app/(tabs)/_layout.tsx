import React, { useEffect, useState } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { Tabs, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { mobileApi } from "@/api/client";
import { computeRemainingMs } from "@/api/url-and-gate-utils";
import { AppIcon } from "@/components/AppIcon";
import { useActiveInstance, useAppStore } from "@/state/app-store";
import { mergeGateQueue } from "@/state/gate-machine";
import { MONO_FONT, useTheme } from "@/theme/tokens";

export default function TabsLayout() {
  const palette = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const hydrated = useAppStore((s) => s.hydrated);
  const activeInstance = useActiveInstance();
  const sessionExpiredInstanceId = useAppStore((s) => s.sessionExpiredInstanceId);
  const clockOffsets = useAppStore((s) => s.clockOffsetByInstance);

  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (hydrated && !activeInstance && !sessionExpiredInstanceId) {
      router.replace("/(auth)/login");
    }
  }, [hydrated, activeInstance, sessionExpiredInstanceId, router]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  const gateSummaryQuery = useQuery({
    queryKey: ["gate-queue", activeInstance?.id ?? "none", "pending"],
    enabled: Boolean(activeInstance),
    refetchInterval: 20_000,
    queryFn: async () => {
      if (!activeInstance) return [];
      const [mine, approvals] = await Promise.all([
        mobileApi.listDrafts(activeInstance.id, "prepared"),
        mobileApi.listApprovals(activeInstance.id, "pending"),
      ]);
      return mergeGateQueue(mine.drafts, approvals.drafts);
    },
  });

  const pendingItems = gateSummaryQuery.data ?? [];
  const clockOffset = activeInstance ? (clockOffsets[activeInstance.id] ?? 0) : 0;

  let minRemainingMs = Number.POSITIVE_INFINITY;
  for (const item of pendingItems) {
    const rem = computeRemainingMs(item.expiresAt, clockOffset, nowMs);
    if (rem < minRemainingMs) minRemainingMs = rem;
  }

  const badgeBg =
    pendingItems.length === 0
      ? "transparent"
      : minRemainingMs < 3 * 60_000
        ? palette.danger
        : minRemainingMs < 10 * 60_000
          ? palette.warn
          : palette.accent;

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: palette.accent,
        tabBarInactiveTintColor: palette.muted,
        tabBarStyle: {
          backgroundColor: palette.surfaceSidebar,
          borderTopColor: palette.layoutBorder,
          borderTopWidth: 1,
          height: 58 + Math.max(insets.bottom, Platform.OS === "ios" ? 10 : 6),
          paddingBottom: Math.max(insets.bottom, 6),
          paddingTop: 6,
        },
        tabBarLabelStyle: {
          fontSize: 12,
          fontWeight: "600",
        },
      }}
    >
      <Tabs.Screen
        name="gate"
        options={{
          title: "闸门",
          tabBarIcon: ({ color, size }) => (
            <View style={styles.iconWrap}>
              <AppIcon name="shield" size={size} color={color} />
              {pendingItems.length > 0 ? (
                <View style={[styles.badge, { backgroundColor: badgeBg }]}>
                  <Text style={styles.badgeText}>
                    {pendingItems.length > 99 ? "99+" : String(pendingItems.length)}
                  </Text>
                </View>
              ) : null}
            </View>
          ),
        }}
      />
      <Tabs.Screen
        name="inbox"
        options={{
          title: "收件",
          tabBarIcon: ({ color, size }) => <AppIcon name="inbox" size={size} color={color} />,
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: "设置",
          tabBarIcon: ({ color, size }) => <AppIcon name="settings" size={size} color={color} />,
        }}
      />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  iconWrap: {
    width: 34,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    position: "absolute",
    top: -4,
    right: -8,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    color: "#ffffff",
    fontSize: 10,
    fontWeight: "800",
    fontFamily: MONO_FONT,
  },
});
