import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { mobileApi } from "@/api/client";
import { computeRemainingMs, formatCountdownMmSs } from "@/api/url-and-gate-utils";
import { AppIcon } from "@/components/AppIcon";
import { useActiveInstance, useAppStore } from "@/state/app-store";
import { mergeGateQueue, type UnifiedGateQueueItem } from "@/state/gate-machine";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

type GateTabFilter = "pending" | "history";

function statusLabel(status: UnifiedGateQueueItem["status"]): string {
  switch (status) {
    case "sending":
      return "投递中 409";
    case "send_unknown":
      return "结果未知";
    case "sent":
      return "已发送";
    case "rejected":
      return "已拒绝";
    case "expired":
      return "已过期";
    case "prepared":
    default:
      return "待确认";
  }
}

export default function GateQueueScreen() {
  const palette = useTheme();
  const router = useRouter();
  const activeInstance = useActiveInstance();
  const clockOffsets = useAppStore((s) => s.clockOffsetByInstance);
  const sseStatus = useAppStore((s) => s.sseStatus);

  const [filter, setFilter] = useState<GateTabFilter>("pending");
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const pendingQuery = useQuery({
    queryKey: ["gate-queue", activeInstance?.id ?? "none", "pending"],
    enabled: Boolean(activeInstance) && filter === "pending",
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

  const historyQuery = useQuery({
    queryKey: ["gate-queue", activeInstance?.id ?? "none", "history"],
    enabled: Boolean(activeInstance) && filter === "history",
    queryFn: async () => {
      if (!activeInstance) return [];
      const [allMine, rejectedApprovals] = await Promise.all([
        mobileApi.listDrafts(activeInstance.id),
        mobileApi.listApprovals(activeInstance.id, "rejected"),
      ]);
      const nonPrepared = allMine.drafts.filter((d) => d.status !== "prepared");
      const merged = mergeGateQueue(nonPrepared, rejectedApprovals.drafts);
      return merged.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    },
  });

  const activeQuery = filter === "pending" ? pendingQuery : historyQuery;
  const items = useMemo(() => activeQuery.data ?? [], [activeQuery.data]);
  const clockOffsetMs = activeInstance ? (clockOffsets[activeInstance.id] ?? 0) : 0;

  const sseBadge =
    sseStatus === "connected"
      ? {
          label: "SSE 在线",
          bg: palette.okBg,
          fg: palette.ok,
          border: palette.okBorder,
          dot: palette.ok,
        }
      : sseStatus === "connecting"
        ? {
            label: "重连中",
            bg: palette.warnBg,
            fg: palette.warn,
            border: palette.warnBorder,
            dot: palette.warn,
          }
        : {
            label: "SSE 离线",
            bg: palette.surfaceMuted,
            fg: palette.muted,
            border: palette.layoutBorder,
            dot: palette.disabledFg,
          };

  const renderCard = ({ item }: { item: UnifiedGateQueueItem }) => {
    const remainingMs = computeRemainingMs(item.expiresAt, clockOffsetMs, nowMs);
    const isUrgentRed = item.status === "prepared" && remainingMs < 3 * 60_000;
    const isWarnAmber =
      item.status === "prepared" && remainingMs >= 3 * 60_000 && remainingMs < 10 * 60_000;

    const countdownBg =
      item.status === "sending"
        ? palette.infoBg
        : item.status === "send_unknown"
          ? palette.dangerBg
          : item.status !== "prepared"
          ? palette.surfaceMuted
          : isUrgentRed
            ? palette.dangerBg
            : isWarnAmber
              ? palette.warnBg
              : palette.accentSelected;

    const countdownFg =
      item.status === "sending"
        ? palette.info
        : item.status === "send_unknown"
          ? palette.danger
          : item.status !== "prepared"
          ? palette.muted
          : isUrgentRed
            ? palette.danger
            : isWarnAmber
              ? palette.warn
              : palette.accentInk;

    const countdownLabel =
      item.status === "prepared"
        ? remainingMs > 0
          ? formatCountdownMmSs(remainingMs)
          : "00:00"
        : statusLabel(item.status);

    const recipientsText =
      item.to.length > 0 ? item.to.join(", ") : "（无收件人）";

    return (
      <Pressable
        accessibilityRole="button"
        onPress={() =>
          router.push({
            pathname: "/gate/[draftId]",
            params: { draftId: item.id },
          })
        }
        style={({ pressed }) => [
          styles.card,
          {
            backgroundColor: palette.card,
            borderColor: isUrgentRed
              ? palette.dangerBorder
              : item.status === "sending"
                ? palette.infoBorder
                : item.status === "send_unknown"
                  ? palette.dangerBorder
                  : palette.layoutBorder,
            opacity: pressed ? 0.9 : 1,
          },
        ]}
      >
        <View style={styles.cardTopRow}>
          <View style={styles.badgesRow}>
            {item.isApproval ? (
              <View
                style={[
                  styles.pill,
                  { backgroundColor: palette.infoBg, borderColor: palette.infoBorder },
                ]}
              >
                <Text style={[styles.pillText, { color: palette.info }]}>跨人审批</Text>
              </View>
            ) : (
              <View
                style={[
                  styles.pill,
                  {
                    backgroundColor:
                      item.source === "mcp" ? palette.accentSelected : palette.surfaceSubtle,
                    borderColor:
                      item.source === "mcp" ? palette.accentBorder : palette.layoutBorder,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.pillText,
                    { color: item.source === "mcp" ? palette.accentInk : palette.muted },
                  ]}
                >
                  {item.source === "mcp" ? "AI 起草" : "本人起草"}
                </Text>
              </View>
            )}

            {item.dryRun ? (
              <View
                style={[
                  styles.pill,
                  { backgroundColor: palette.warnBg, borderColor: palette.warnBorder },
                ]}
              >
                <Text style={[styles.pillText, { color: palette.warn }]}>DRY-RUN</Text>
              </View>
            ) : null}

            {item.status === "sending" || item.status === "send_unknown" ? (
              <View
                style={[
                  styles.pill,
                  item.status === "send_unknown"
                    ? { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder }
                    : { backgroundColor: palette.infoBg, borderColor: palette.infoBorder },
                ]}
              >
                <Text
                  style={[
                    styles.pillText,
                    { color: item.status === "send_unknown" ? palette.danger : palette.info },
                  ]}
                >
                  {item.status === "send_unknown" ? "409 结果未知" : "409 投递锁"}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={[styles.countdownChip, { backgroundColor: countdownBg }]}>
            <AppIcon
              name={item.status === "sending" || item.status === "send_unknown" ? "lock" : "clock"}
              size={12}
              color={countdownFg}
            />
            <Text style={[styles.countdownText, { color: countdownFg }]}>{countdownLabel}</Text>
          </View>
        </View>

        <Text numberOfLines={2} style={[styles.subject, { color: palette.ink }]}>
          {item.subject || "（无主题草稿）"}
        </Text>

        <View style={styles.metaList}>
          <Text numberOfLines={1} style={[styles.metaLine, { color: palette.muted }]}>
            发件：{item.from || item.mailboxId}
            {item.ownerEmail ? ` · 起草人 ${item.ownerEmail}` : ""}
          </Text>
          <Text numberOfLines={1} style={[styles.metaLine, { color: palette.ink }]}>
            收件：{recipientsText}
          </Text>
        </View>

        <View style={[styles.cardFooter, { borderTopColor: palette.layoutBorder }]}>
          <Text style={[styles.draftIdText, { color: palette.muted }]}>{item.id}</Text>
          <View style={styles.enterAction}>
            <Text style={[styles.enterText, { color: palette.accent }]}>
              {item.status === "prepared" ? "核对并拍板" : "查看快照"}
            </Text>
            <AppIcon name="chevrons-right" size={14} color={palette.accent} />
          </View>
        </View>
      </Pressable>
    );
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]} edges={["top"]}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Text style={[styles.screenTitle, { color: palette.ink }]}>发信闸门</Text>
          {activeInstance ? (
            <Text numberOfLines={1} style={[styles.instanceSub, { color: palette.muted }]}>
              {activeInstance.label} · {activeInstance.userEmail}
            </Text>
          ) : null}
        </View>
        <View style={styles.headerRight}>
          <View
            style={[
              styles.sseBadge,
              { backgroundColor: sseBadge.bg, borderColor: sseBadge.border },
            ]}
          >
            <View style={[styles.sseDot, { backgroundColor: sseBadge.dot }]} />
            <Text style={[styles.sseBadgeText, { color: sseBadge.fg }]}>{sseBadge.label}</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新发信闸门"
            onPress={() => void activeQuery.refetch()}
            style={[
              styles.refreshBtn,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <AppIcon name="refresh" size={18} color={palette.accent} />
          </Pressable>
        </View>
      </View>

      <View
        style={[
          styles.segmented,
          { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
        ]}
      >
        <Pressable
          accessibilityRole="tab"
          accessibilityState={{ selected: filter === "pending" }}
          onPress={() => setFilter("pending")}
          style={[
            styles.segBtn,
            filter === "pending" && {
              backgroundColor: palette.card,
              borderColor: palette.accentBorder,
              borderWidth: 1,
            },
          ]}
        >
          <Text
            style={[
              styles.segText,
              { color: filter === "pending" ? palette.ink : palette.muted },
            ]}
          >
            待处理（按过期紧迫度）
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="tab"
          accessibilityState={{ selected: filter === "history" }}
          onPress={() => setFilter("history")}
          style={[
            styles.segBtn,
            filter === "history" && {
              backgroundColor: palette.card,
              borderColor: palette.accentBorder,
              borderWidth: 1,
            },
          ]}
        >
          <Text
            style={[
              styles.segText,
              { color: filter === "history" ? palette.ink : palette.muted },
            ]}
          >
            历史记录
          </Text>
        </Pressable>
      </View>

      {activeQuery.isLoading ? (
        <View style={styles.centerState}>
          <ActivityIndicator color={palette.accent} />
          <Text style={[styles.stateText, { color: palette.muted }]}>正在拉取闸门队列…</Text>
        </View>
      ) : activeQuery.isError ? (
        <View style={styles.centerState}>
          <AppIcon name="warn" size={28} color={palette.danger} />
          <Text style={[styles.stateTitle, { color: palette.ink }]}>读取闸门队列失败</Text>
          <Text style={[styles.stateText, { color: palette.muted }]}>
            {activeQuery.error instanceof Error ? activeQuery.error.message : "请检查网络或实例连接"}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void activeQuery.refetch()}
            style={[styles.retryBtn, { backgroundColor: palette.accent }]}
          >
            <Text style={[styles.retryText, { color: palette.accentPrimaryFg }]}>重试</Text>
          </Pressable>
        </View>
      ) : (
        <FlatList
          data={items}
          keyExtractor={(item) => item.id}
          renderItem={renderCard}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={activeQuery.isRefetching}
              onRefresh={() => void activeQuery.refetch()}
              tintColor={palette.accent}
            />
          }
          ListEmptyComponent={
            <View
              style={[
                styles.emptyCard,
                { backgroundColor: palette.card, borderColor: palette.layoutBorder },
              ]}
            >
              <AppIcon name="shield" size={32} color={palette.accent} />
              <Text style={[styles.stateTitle, { color: palette.ink }]}>
                {filter === "pending" ? "当前没有待外发确认的草稿" : "暂无历史记录"}
              </Text>
              <Text style={[styles.stateText, { color: palette.muted }]}>
                {filter === "pending"
                  ? "AI Agent 起草的 30 分钟草稿与同事跨人审批请求会实时出现在此队列。"
                  : "已发送、已拒绝或过期的草稿记录将显示在此处（正文快照已按隐私策略清除）。"}
              </Text>
            </View>
          }
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  headerLeft: { flex: 1 },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  sseBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
  },
  sseDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  sseBadgeText: {
    fontSize: 11,
    fontWeight: "700",
  },
  screenTitle: { fontSize: 24, fontWeight: "800", letterSpacing: -0.3 },
  instanceSub: { fontSize: 12, marginTop: 2 },
  refreshBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  segmented: {
    marginHorizontal: 16,
    marginBottom: 12,
    padding: 4,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    flexDirection: "row",
    gap: 4,
  },
  segBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: RADIUS.sm,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
  },
  segText: { fontSize: 13, fontWeight: "700" },
  listContent: {
    paddingHorizontal: 16,
    paddingBottom: 24,
    gap: 12,
  },
  card: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  cardTopRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  badgesRow: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  pill: {
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  pillText: {
    fontSize: 11,
    fontWeight: "700",
  },
  countdownChip: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  countdownText: {
    fontSize: 12,
    fontWeight: "800",
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  subject: {
    fontSize: 16,
    fontWeight: "700",
    lineHeight: 22,
  },
  metaList: {
    gap: 3,
  },
  metaLine: {
    fontSize: 13,
  },
  cardFooter: {
    borderTopWidth: 1,
    paddingTop: 10,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  draftIdText: {
    fontSize: 11,
    fontFamily: MONO_FONT,
  },
  enterAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  enterText: {
    fontSize: 13,
    fontWeight: "700",
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 28,
    gap: 10,
  },
  emptyCard: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 28,
    alignItems: "center",
    gap: 10,
    marginTop: 12,
  },
  stateTitle: {
    fontSize: 16,
    fontWeight: "700",
    textAlign: "center",
  },
  stateText: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: "center",
  },
  retryBtn: {
    minHeight: 44,
    paddingHorizontal: 22,
    borderRadius: RADIUS.md,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 6,
  },
  retryText: {
    fontSize: 14,
    fontWeight: "700",
  },
});
