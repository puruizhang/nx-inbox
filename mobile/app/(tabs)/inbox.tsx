import React, { useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import type { MailboxId } from "@contract/index";
import { mobileApi, type MailboxItem, type MessageSummary } from "@/api/client";
import { computeRemainingMs, formatCountdownMmSs } from "@/api/url-and-gate-utils";
import { AppIcon } from "@/components/AppIcon";
import {
  listCachedMailboxes,
  listCachedMessageHeaders,
  replaceMailboxesCache,
  upsertMessageHeadersCache,
} from "@/db/sqlite";
import { useActiveInstance, useAppStore } from "@/state/app-store";
import { mergeGateQueue } from "@/state/gate-machine";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export default function InboxScreen() {
  const palette = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const activeInstance = useActiveInstance();
  const selectedMailboxId = useAppStore((s) => s.selectedMailboxId);
  const setSelectedMailboxId = useAppStore((s) => s.setSelectedMailboxId);
  const clockOffsets = useAppStore((s) => s.clockOffsetByInstance);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedNoticeMsg, setSelectedNoticeMsg] = useState<MessageSummary | null>(null);

  const mailboxesQuery = useQuery({
    queryKey: ["mailboxes", activeInstance?.id ?? "none"],
    enabled: Boolean(activeInstance),
    queryFn: async () => {
      if (!activeInstance) return [];
      try {
        const boxes = await mobileApi.listMailboxes(activeInstance.id);
        await replaceMailboxesCache(
          activeInstance.id,
          boxes.map((b) => ({
            mailboxId: b.id,
            displayName: b.displayName,
            address: b.address,
            provider: b.provider,
            status: b.status,
            enabled: b.enabled !== false,
            connectionId: b.connectionId ?? null,
            folderRole: b.folderRole ?? null,
          })),
        );
        return boxes;
      } catch (err) {
        const cached = await listCachedMailboxes(activeInstance.id);
        if (cached.length > 0) {
          return cached.map<MailboxItem>((c) => ({
            id: c.mailboxId as MailboxId,
            displayName: c.displayName,
            address: c.address,
            provider: c.provider,
            status: c.status,
            enabled: c.enabled,
            connectionId: c.connectionId ?? undefined,
            folderRole: c.folderRole ?? undefined,
          }));
        }
        throw err;
      }
    },
  });

  const messagesQuery = useQuery({
    queryKey: ["inbox-headers", activeInstance?.id ?? "none", selectedMailboxId ?? "all"],
    enabled: Boolean(activeInstance),
    queryFn: async () => {
      if (!activeInstance) return { messages: [] as MessageSummary[], offline: false };
      try {
        const res = await mobileApi.searchMessages(activeInstance.id, {
          mailboxId: selectedMailboxId ?? undefined,
          limit: 40,
        });
        await upsertMessageHeadersCache(
          activeInstance.id,
          res.messages.map((m) => ({
            messageId: m.id,
            mailboxId: m.mailboxId,
            subject: m.subject,
            from: m.from,
            receivedAt: m.receivedAt,
            unread: Boolean(m.unread),
            starred: Boolean(m.starred),
            hasAttachments: Boolean(m.attachments?.length),
            conversationId: m.conversationId ?? null,
          })),
        );
        return { messages: res.messages, offline: false };
      } catch (err) {
        const cached = await listCachedMessageHeaders(activeInstance.id, 40);
        if (cached.length > 0) {
          const filtered = selectedMailboxId
            ? cached.filter((c) => c.mailboxId === selectedMailboxId)
            : cached;
          return {
            messages: filtered.map<MessageSummary>((c) => ({
              id: c.messageId,
              mailboxId: c.mailboxId as MailboxId,
              subject: c.subject,
              from: c.from,
              receivedAt: c.receivedAt,
              labels: [],
              unread: c.unread,
              starred: c.starred,
              conversationId: c.conversationId ?? undefined,
            })),
            offline: true,
          };
        }
        throw err;
      }
    },
  });

  const gateBannerQuery = useQuery({
    queryKey: ["gate-queue", activeInstance?.id ?? "none", "pending"],
    enabled: Boolean(activeInstance),
    queryFn: async () => {
      if (!activeInstance) return [];
      const [mine, approvals] = await Promise.all([
        mobileApi.listDrafts(activeInstance.id, "prepared"),
        mobileApi.listApprovals(activeInstance.id, "pending"),
      ]);
      return mergeGateQueue(mine.drafts, approvals.drafts);
    },
  });

  const mailboxes = mailboxesQuery.data ?? [];
  const activeBox = useMemo(
    () => mailboxes.find((b) => b.id === selectedMailboxId) ?? null,
    [mailboxes, selectedMailboxId],
  );
  const pendingGate = gateBannerQuery.data ?? [];
  const nextUrgent = pendingGate[0];
  const clockOffset = activeInstance ? (clockOffsets[activeInstance.id] ?? 0) : 0;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]} edges={["top"]}>
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          onPress={() => setDrawerOpen(true)}
          style={[
            styles.mailboxPill,
            { backgroundColor: palette.card, borderColor: palette.layoutBorder },
          ]}
        >
          <View style={[styles.liveDot, { backgroundColor: palette.ok }]} />
          <Text numberOfLines={1} style={[styles.mailboxPillText, { color: palette.ink }]}>
            {activeBox ? `${activeBox.displayName}` : "全部邮箱收件"}
          </Text>
          <AppIcon name="chevron-down" size={16} color={palette.muted} />
        </Pressable>

        <View style={styles.headerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新收件列表"
            onPress={() => void messagesQuery.refetch()}
            style={[
              styles.iconBtn,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <AppIcon name="refresh" size={18} color={palette.ink} />
          </Pressable>
        </View>
      </View>

      {nextUrgent ? (
        <Pressable
          accessibilityRole="button"
          onPress={() =>
            router.push({
              pathname: "/gate/[draftId]",
              params: { draftId: nextUrgent.id },
            })
          }
          style={[
            styles.urgentBanner,
            { backgroundColor: palette.warnBg, borderColor: palette.warnBorder },
          ]}
        >
          <AppIcon name="shield" size={18} color={palette.warn} />
          <Text numberOfLines={1} style={[styles.urgentText, { color: palette.warn }]}>
            {`闸门有 ${pendingGate.length} 封待发草稿 · 最快 ${formatCountdownMmSs(
              computeRemainingMs(nextUrgent.expiresAt, clockOffset),
            )} 过期`}
          </Text>
          <AppIcon name="chevrons-right" size={16} color={palette.warn} />
        </Pressable>
      ) : null}

      {messagesQuery.data?.offline ? (
        <View
          style={[
            styles.offlineStrip,
            { backgroundColor: palette.surfaceMuted, borderColor: palette.layoutBorder },
          ]}
        >
          <Text style={[styles.offlineText, { color: palette.muted }]}>
            离线只读模式：仅展示本地 SQLite 缓存的摘要头（不包含正文）
          </Text>
        </View>
      ) : null}

      {messagesQuery.isLoading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={palette.accent} />
          <Text style={[styles.centerSub, { color: palette.muted }]}>正在同步邮件摘要头…</Text>
        </View>
      ) : messagesQuery.isError ? (
        <View style={styles.centerBox}>
          <AppIcon name="warn" size={28} color={palette.danger} />
          <Text style={[styles.centerTitle, { color: palette.ink }]}>读取收件列表失败</Text>
          <Text style={[styles.centerSub, { color: palette.muted }]}>
            {messagesQuery.error instanceof Error ? messagesQuery.error.message : "请稍后重试"}
          </Text>
        </View>
      ) : (
        <FlatList
          data={messagesQuery.data?.messages ?? []}
          keyExtractor={(item) => `${item.mailboxId}:${item.id}`}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={messagesQuery.isRefetching}
              onRefresh={() => void messagesQuery.refetch()}
              tintColor={palette.accent}
            />
          }
          renderItem={({ item }) => (
            <Pressable
              accessibilityRole="button"
              onPress={() => setSelectedNoticeMsg(item)}
              style={({ pressed }) => [
                styles.msgCard,
                {
                  backgroundColor: palette.card,
                  borderColor: palette.layoutBorder,
                  opacity: pressed ? 0.9 : 1,
                },
              ]}
            >
              <View style={styles.msgTopRow}>
                <View style={styles.senderRow}>
                  {item.unread ? (
                    <View style={[styles.unreadDot, { backgroundColor: palette.accent }]} />
                  ) : null}
                  <Text numberOfLines={1} style={[styles.senderText, { color: palette.ink }]}>
                    {item.from}
                  </Text>
                </View>
                <Text style={[styles.timeText, { color: palette.muted }]}>
                  {formatShortTime(item.receivedAt)}
                </Text>
              </View>
              <View style={styles.msgBottomRow}>
                <Text numberOfLines={2} style={[styles.subjectText, { color: palette.ink }]}>
                  {item.subject || "（无主题）"}
                </Text>
                {item.attachments?.length ? (
                  <AppIcon name="paperclip" size={14} color={palette.muted} />
                ) : null}
              </View>
            </Pressable>
          )}
          ListEmptyComponent={
            <View
              style={[
                styles.emptyCard,
                { backgroundColor: palette.card, borderColor: palette.layoutBorder },
              ]}
            >
              <AppIcon name="inbox" size={30} color={palette.muted} />
              <Text style={[styles.centerTitle, { color: palette.ink }]}>收件列表为空</Text>
              <Text style={[styles.centerSub, { color: palette.muted }]}>
                {mailboxes.length === 0
                  ? "尚未连接邮箱，请点击顶部胶囊或前往 Web 控制台完成邮箱绑定。"
                  : "当前筛选条件下没有最近邮件。"}
              </Text>
            </View>
          }
        />
      )}

      <Modal visible={drawerOpen} transparent animationType="slide" onRequestClose={() => setDrawerOpen(false)}>
        <View style={[styles.modalOverlay, { backgroundColor: palette.overlay }]}>
          <Pressable style={styles.flex} onPress={() => setDrawerOpen(false)} />
          <View
            style={[
              styles.drawer,
              {
                backgroundColor: palette.card,
                borderColor: palette.layoutBorder,
                paddingBottom: Math.max(20, insets.bottom + 10),
              },
            ]}
          >
            <Text style={[styles.drawerTitle, { color: palette.ink }]}>切换连接与文件夹</Text>

            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setSelectedMailboxId(null);
                setDrawerOpen(false);
              }}
              style={[
                styles.drawerRow,
                {
                  backgroundColor: !selectedMailboxId ? palette.accentSelected : palette.surfaceSubtle,
                  borderColor: !selectedMailboxId ? palette.accentBorder : palette.layoutBorder,
                },
              ]}
            >
              <AppIcon name="inbox" size={18} color={!selectedMailboxId ? palette.accent : palette.muted} />
              <Text style={[styles.drawerRowText, { color: palette.ink }]}>全部已连接邮箱</Text>
            </Pressable>

            {mailboxes.map((box) => {
              const active = selectedMailboxId === box.id;
              return (
                <Pressable
                  key={box.id}
                  accessibilityRole="button"
                  onPress={() => {
                    setSelectedMailboxId(box.id);
                    setDrawerOpen(false);
                  }}
                  style={[
                    styles.drawerRow,
                    {
                      backgroundColor: active ? palette.accentSelected : palette.surfaceSubtle,
                      borderColor: active ? palette.accentBorder : palette.layoutBorder,
                    },
                  ]}
                >
                  <View style={styles.flex}>
                    <Text numberOfLines={1} style={[styles.drawerRowText, { color: palette.ink }]}>
                      {box.displayName}
                    </Text>
                    <Text numberOfLines={1} style={[styles.drawerSub, { color: palette.muted }]}>
                      {box.address} · {box.provider}
                    </Text>
                  </View>
                  {active ? <AppIcon name="check" size={18} color={palette.accent} /> : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      </Modal>

      <Modal
        visible={Boolean(selectedNoticeMsg)}
        transparent
        animationType="fade"
        onRequestClose={() => setSelectedNoticeMsg(null)}
      >
        <View style={[styles.modalOverlay, { backgroundColor: palette.overlay, justifyContent: "center", padding: 20 }]}>
          <View style={[styles.previewModal, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
            <Text style={[styles.drawerTitle, { color: palette.ink }]}>
              {selectedNoticeMsg?.subject || "（无主题）"}
            </Text>
            <Text style={[styles.drawerSub, { color: palette.muted }]}>
              发件人：{selectedNoticeMsg?.from}
            </Text>
            <Text style={[styles.previewHint, { color: palette.muted }]}>
              完整无 JS 沙盒读信、ClamAV 附件隔离与日历回执跳闸门将在 PR-4 阶段接入。当前可前往「闸门」处理 AI 草稿与跨人审批。
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setSelectedNoticeMsg(null)}
              style={[styles.closePreviewBtn, { backgroundColor: palette.accent }]}
            >
              <Text style={[styles.closePreviewText, { color: palette.accentPrimaryFg }]}>知道了</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  header: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  mailboxPill: {
    flex: 1,
    minHeight: 44,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  mailboxPillText: {
    flex: 1,
    fontSize: 14,
    fontWeight: "700",
  },
  headerActions: {
    flexDirection: "row",
    gap: 8,
  },
  iconBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  urgentBanner: {
    marginHorizontal: 16,
    marginBottom: 10,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  urgentText: {
    flex: 1,
    fontSize: 13,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  offlineStrip: {
    marginHorizontal: 16,
    marginBottom: 10,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  offlineText: {
    fontSize: 12,
  },
  listContent: {
    paddingHorizontal: 16,
    paddingBottom: 24,
    gap: 8,
  },
  msgCard: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 14,
    gap: 6,
  },
  msgTopRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  senderRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  senderText: {
    flex: 1,
    fontSize: 14,
    fontWeight: "700",
  },
  timeText: {
    fontSize: 12,
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  msgBottomRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  subjectText: {
    flex: 1,
    fontSize: 14,
    lineHeight: 20,
  },
  centerBox: {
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
    gap: 8,
    marginTop: 12,
  },
  centerTitle: { fontSize: 16, fontWeight: "700" },
  centerSub: { fontSize: 13, textAlign: "center", lineHeight: 19 },
  modalOverlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  drawer: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: 1,
    padding: 18,
    gap: 10,
    maxHeight: "70%",
  },
  drawerTitle: {
    fontSize: 17,
    fontWeight: "800",
    marginBottom: 4,
  },
  drawerRow: {
    minHeight: 48,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  drawerRowText: {
    fontSize: 14,
    fontWeight: "700",
  },
  drawerSub: {
    fontSize: 12,
    marginTop: 2,
  },
  previewModal: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 18,
    gap: 10,
  },
  previewHint: {
    fontSize: 13,
    lineHeight: 19,
  },
  closePreviewBtn: {
    minHeight: 44,
    borderRadius: RADIUS.md,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4,
  },
  closePreviewText: {
    fontSize: 14,
    fontWeight: "700",
  },
});
