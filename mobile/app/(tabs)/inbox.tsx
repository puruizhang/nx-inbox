import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import type { InstanceId, MailboxId } from "@contract/index";
import {
  mobileApi,
  type MailboxItem,
  type MessageSummary,
  type SyncStatus,
} from "@/api/client";
import { computeRemainingMs, formatCountdownMmSs } from "@/api/url-and-gate-utils";
import { AppIcon } from "@/components/AppIcon";
import {
  ConnectionFolderSheet,
  type ConnectionSummaryItem,
} from "@/components/ConnectionFolderSheet";
import {
  deleteCachedMessageHeader,
  listCachedMailboxes,
  listCachedMessageHeaders,
  replaceMailboxesCache,
  upsertMessageHeadersCache,
} from "@/db/sqlite";
import {
  formatShortTime,
  parseSender,
  resolveFolderLabel,
  sortFoldersByRole,
} from "@/mail/mail-utils";
import { useActiveInstance, useAppStore } from "@/state/app-store";
import { mergeGateQueue } from "@/state/gate-machine";
import { queryClient } from "@/state/query-client";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

type DateRangeOption = "7" | "30" | "all";
const PAGE_LIMIT = 25;
const ARCHIVE_UNDO_MS = 4000;
const URGENT_WINDOW_MS = 5 * 60_000;

function messageKey(msg: Pick<MessageSummary, "mailboxId" | "id">): string {
  return `${msg.mailboxId}::${msg.id}`;
}

export default function InboxScreen() {
  const palette = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const activeInstance = useActiveInstance();

  const selectedConnectionId = useAppStore((s) => s.selectedConnectionId);
  const selectedMailboxId = useAppStore((s) => s.selectedMailboxId);
  const selectMailboxFolder = useAppStore((s) => s.selectMailboxFolder);
  const clockOffsets = useAppStore((s) => s.clockOffsetByInstance);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [range, setRange] = useState<DateRangeOption>("7");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [extraPages, setExtraPages] = useState<MessageSummary[]>([]);
  const [overrideNextCursor, setOverrideNextCursor] = useState<string | null | undefined>(undefined);
  const [patchedByKey, setPatchedByKey] = useState<Record<string, Partial<MessageSummary>>>({});
  const [hiddenArchiveKeys, setHiddenArchiveKeys] = useState<Set<string>>(() => new Set());
  const [undoBanner, setUndoBanner] = useState<{ key: string; message: MessageSummary } | null>(null);
  const [actionToast, setActionToast] = useState<{ text: string; isError?: boolean } | null>(null);

  const pendingArchiveRef = useRef<{
    key: string;
    message: MessageSummary;
    instanceId: InstanceId;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const syncPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const actionToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showActionToast = useCallback((text: string, isError = false) => {
    if (actionToastTimerRef.current) clearTimeout(actionToastTimerRef.current);
    setActionToast({ text, isError });
    actionToastTimerRef.current = setTimeout(() => setActionToast(null), 2600);
  }, []);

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

  const accountConnectionsQuery = useQuery({
    queryKey: ["account-mailboxes", activeInstance?.id ?? "none"],
    enabled: Boolean(activeInstance),
    retry: false,
    queryFn: async () => {
      if (!activeInstance) return { mailboxes: [], oauth: [] };
      return mobileApi.listAccountConnections(activeInstance.id);
    },
  });

  const mailboxes = mailboxesQuery.data ?? [];

  const connections = useMemo<ConnectionSummaryItem[]>(() => {
    const map = new Map<string, ConnectionSummaryItem>();
    for (const box of mailboxes) {
      const id = box.connectionId || box.id;
      if (!map.has(id)) {
        map.set(id, {
          id,
          address: box.address,
          provider: box.provider,
          status: box.status,
          enabled: box.enabled !== false && box.status !== "disabled",
        });
      }
    }
    const acct = accountConnectionsQuery.data;
    if (acct) {
      for (const box of acct.mailboxes) {
        const existing = map.get(box.id);
        if (existing) {
          existing.address = box.address || existing.address;
          existing.provider = box.provider || existing.provider;
          existing.status = box.status;
          existing.enabled = box.enabled;
        } else {
          map.set(box.id, {
            id: box.id,
            address: box.address,
            provider: box.provider,
            status: box.status,
            enabled: box.enabled,
          });
        }
      }
      for (const oauth of acct.oauth) {
        const normalizedProvider = oauth.provider === "microsoft" ? "outlook" : oauth.provider;
        const existing = map.get(oauth.id);
        if (existing) {
          existing.address = oauth.address || existing.address;
          existing.provider = normalizedProvider || existing.provider;
          existing.status = oauth.status;
          existing.enabled = oauth.enabled;
          existing.tenant = oauth.tenant;
        } else {
          map.set(oauth.id, {
            id: oauth.id,
            address: oauth.address,
            provider: normalizedProvider,
            status: oauth.status,
            enabled: oauth.enabled,
            tenant: oauth.tenant,
          });
        }
      }
    }
    return [...map.values()];
  }, [mailboxes, accountConnectionsQuery.data]);

  const activeConnection = useMemo(() => {
    if (selectedConnectionId) {
      const match = connections.find((c) => c.id === selectedConnectionId);
      if (match) return match;
    }
    if (selectedMailboxId) {
      const box = mailboxes.find((b) => b.id === selectedMailboxId);
      if (box) {
        const connId = box.connectionId || box.id;
        const match = connections.find((c) => c.id === connId);
        if (match) return match;
      }
    }
    return connections[0] ?? null;
  }, [connections, mailboxes, selectedConnectionId, selectedMailboxId]);

  const connectionFolders = useMemo(() => {
    if (!activeConnection) return [];
    const matching = mailboxes.filter((b) => (b.connectionId || b.id) === activeConnection.id);
    return sortFoldersByRole(matching);
  }, [mailboxes, activeConnection]);

  const activeBox = useMemo(() => {
    if (selectedMailboxId) {
      const found = connectionFolders.find((b) => b.id === selectedMailboxId);
      if (found) return found;
    }
    return connectionFolders.find((b) => b.folderRole === "inbox") ?? connectionFolders[0] ?? null;
  }, [connectionFolders, selectedMailboxId]);

  useEffect(() => {
    if (!mailboxesQuery.isSuccess) return;
    if (activeBox && activeBox.id !== selectedMailboxId) {
      selectMailboxFolder(activeConnection?.id ?? null, activeBox.id);
    }
  }, [mailboxesQuery.isSuccess, activeBox, activeConnection?.id, selectedMailboxId, selectMailboxFolder]);

  const sinceIso = useMemo(() => {
    if (range === "all") return undefined;
    const d = new Date();
    d.setDate(d.getDate() - Number(range));
    return d.toISOString();
  }, [range]);

  const mailboxQueryReady = Boolean(activeInstance) && (Boolean(activeBox) || !mailboxesQuery.isLoading);

  const messagesQuery = useQuery({
    queryKey: [
      "inbox-headers",
      activeInstance?.id ?? "none",
      activeBox?.id ?? "none",
      range,
    ],
    enabled: mailboxQueryReady && (mailboxes.length === 0 || Boolean(activeBox)),
    queryFn: async () => {
      if (!activeInstance) {
        return { messages: [] as MessageSummary[], nextCursor: null, syncStatus: null as SyncStatus | null, offline: false };
      }
      if (mailboxes.length === 0 && !mailboxesQuery.isError) {
        return { messages: [] as MessageSummary[], nextCursor: null, syncStatus: null as SyncStatus | null, offline: false };
      }
      try {
        const res = await mobileApi.searchMessages(activeInstance.id, {
          mailboxId: activeBox?.id,
          since: sinceIso,
          limit: PAGE_LIMIT,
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
        return {
          messages: res.messages,
          nextCursor: res.nextCursor,
          syncStatus: res.syncStatus ?? null,
          offline: false,
        };
      } catch (err) {
        const cached = await listCachedMessageHeaders(activeInstance.id, 300);
        if (cached.length > 0) {
          const filtered = activeBox
            ? cached.filter((c) => c.mailboxId === activeBox.id)
            : cached;
          return {
            messages: filtered.slice(0, 60).map<MessageSummary>((c) => ({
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
            nextCursor: null,
            syncStatus: null,
            offline: true,
          };
        }
        throw err;
      }
    },
  });

  // Reset pagination & optimistic patches when mailbox/range/instance changes
  useEffect(() => {
    setExtraPages([]);
    setOverrideNextCursor(undefined);
    setPatchedByKey({});
  }, [activeInstance?.id, activeBox?.id, range]);

  // 3-second silent polling while server backfill is syncing
  const syncStatus = messagesQuery.data?.syncStatus ?? null;
  useEffect(() => {
    if (syncPollTimerRef.current) {
      clearTimeout(syncPollTimerRef.current);
      syncPollTimerRef.current = null;
    }
    if (syncStatus?.state === "syncing" && activeInstance && activeBox) {
      syncPollTimerRef.current = setTimeout(() => {
        void messagesQuery.refetch();
      }, 3000);
    }
    return () => {
      if (syncPollTimerRef.current) {
        clearTimeout(syncPollTimerRef.current);
        syncPollTimerRef.current = null;
      }
    };
  }, [syncStatus?.state, messagesQuery.dataUpdatedAt, activeInstance, activeBox]);

  const gateBannerQuery = useQuery({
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

  const pendingGate = gateBannerQuery.data ?? [];
  const clockOffset = activeInstance ? (clockOffsets[activeInstance.id] ?? 0) : 0;

  const urgentBannerInfo = useMemo(() => {
    for (const item of pendingGate) {
      if (item.status !== "prepared") continue;
      const rem = computeRemainingMs(item.expiresAt, clockOffset, nowMs);
      if (rem > 0 && rem < URGENT_WINDOW_MS) {
        return { draft: item, remainingMs: rem };
      }
    }
    return null;
  }, [pendingGate, clockOffset, nowMs]);

  useEffect(() => {
    const intervalMs = urgentBannerInfo ? 1000 : 15_000;
    const timer = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [Boolean(urgentBannerInfo)]);

  const commitPendingArchive = useCallback(
    async (pending: { key: string; message: MessageSummary; instanceId: InstanceId }) => {
      try {
        await mobileApi.organizeMessage(pending.instanceId, pending.message.id, {
          mailboxId: pending.message.mailboxId,
          action: "archive",
        });
        await deleteCachedMessageHeader(pending.instanceId, pending.message.id).catch(() => undefined);
        void queryClient.invalidateQueries({ queryKey: ["inbox-headers"] });
      } catch (err) {
        setHiddenArchiveKeys((prev) => {
          const next = new Set(prev);
          next.delete(pending.key);
          return next;
        });
        showActionToast(err instanceof Error ? err.message : "归档失败，已恢复邮件", true);
      }
    },
    [showActionToast],
  );

  // Flush pending archive on unmount or instance switch
  useEffect(() => {
    return () => {
      if (pendingArchiveRef.current) {
        const pending = pendingArchiveRef.current;
        clearTimeout(pending.timer);
        pendingArchiveRef.current = null;
        void commitPendingArchive(pending);
      }
      if (actionToastTimerRef.current) {
        clearTimeout(actionToastTimerRef.current);
      }
    };
  }, [activeInstance?.id, commitPendingArchive]);

  const requestArchive = useCallback(
    (msg: MessageSummary) => {
      if (!activeInstance) return;
      const key = messageKey(msg);
      if (pendingArchiveRef.current) {
        const prev = pendingArchiveRef.current;
        clearTimeout(prev.timer);
        pendingArchiveRef.current = null;
        void commitPendingArchive(prev);
      }

      setHiddenArchiveKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      setUndoBanner({ key, message: msg });

      const timer = setTimeout(() => {
        const current = pendingArchiveRef.current;
        if (current?.key === key) {
          pendingArchiveRef.current = null;
          setUndoBanner(null);
          void commitPendingArchive(current);
        }
      }, ARCHIVE_UNDO_MS);

      pendingArchiveRef.current = {
        key,
        message: msg,
        instanceId: activeInstance.id,
        timer,
      };
    },
    [activeInstance, commitPendingArchive],
  );

  const handleUndoArchive = useCallback(() => {
    const current = pendingArchiveRef.current;
    if (!current) return;
    clearTimeout(current.timer);
    pendingArchiveRef.current = null;
    setUndoBanner(null);
    setHiddenArchiveKeys((prev) => {
      const next = new Set(prev);
      next.delete(current.key);
      return next;
    });
    showActionToast("已撤销归档");
  }, [showActionToast]);

  const handleQuickOrganize = useCallback(
    async (msg: MessageSummary, action: "mark_read" | "star" | "unstar") => {
      if (!activeInstance) return;
      const key = messageKey(msg);
      const patch: Partial<MessageSummary> =
        action === "mark_read" ? { unread: false } : { starred: action === "star" };
      const previousPatch = patchedByKey[key];
      setPatchedByKey((prev) => ({
        ...prev,
        [key]: { ...prev[key], ...patch },
      }));

      try {
        await mobileApi.organizeMessage(activeInstance.id, msg.id, {
          mailboxId: msg.mailboxId,
          action,
        });
        await upsertMessageHeadersCache(activeInstance.id, [
          {
            messageId: msg.id,
            mailboxId: msg.mailboxId,
            subject: msg.subject,
            from: msg.from,
            receivedAt: msg.receivedAt,
            unread: action === "mark_read" ? false : Boolean(msg.unread),
            starred: action === "mark_read" ? Boolean(msg.starred) : action === "star",
            hasAttachments: Boolean(msg.attachments?.length),
            conversationId: msg.conversationId ?? null,
          },
        ]);
        showActionToast(
          action === "mark_read" ? "已标为已读" : action === "star" ? "已添加星标" : "已取消星标",
        );
      } catch (err) {
        setPatchedByKey((prev) => {
          const next = { ...prev };
          if (previousPatch) next[key] = previousPatch;
          else delete next[key];
          return next;
        });
        showActionToast(err instanceof Error ? err.message : "操作失败", true);
      }
    },
    [activeInstance, patchedByKey, showActionToast],
  );

  const handleRefresh = useCallback(async () => {
    if (!activeInstance || manualRefreshing) return;
    setManualRefreshing(true);
    try {
      await mailboxesQuery.refetch();
      if (activeBox) {
        const res = await mobileApi.searchMessages(activeInstance.id, {
          mailboxId: activeBox.id,
          since: sinceIso,
          limit: PAGE_LIMIT,
          refresh: true,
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
        queryClient.setQueryData(
          ["inbox-headers", activeInstance.id, activeBox.id, range],
          {
            messages: res.messages,
            nextCursor: res.nextCursor,
            syncStatus: res.syncStatus ?? null,
            offline: false,
          },
        );
        setExtraPages([]);
        setOverrideNextCursor(undefined);
      }
      void gateBannerQuery.refetch();
    } catch (err) {
      showActionToast(err instanceof Error ? err.message : "刷新失败", true);
    } finally {
      setManualRefreshing(false);
    }
  }, [activeInstance, manualRefreshing, mailboxesQuery, activeBox, sinceIso, range, gateBannerQuery, showActionToast]);

  const effectiveNextCursor =
    overrideNextCursor !== undefined ? overrideNextCursor : (messagesQuery.data?.nextCursor ?? null);

  const handleLoadMore = useCallback(async () => {
    if (!activeInstance || !activeBox || !effectiveNextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await mobileApi.searchMessages(activeInstance.id, {
        mailboxId: activeBox.id,
        since: sinceIso,
        cursor: effectiveNextCursor,
        limit: PAGE_LIMIT,
      });
      setExtraPages((prev) => [...prev, ...res.messages]);
      setOverrideNextCursor(res.nextCursor);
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
    } catch (err) {
      showActionToast(err instanceof Error ? err.message : "加载更多失败", true);
    } finally {
      setLoadingMore(false);
    }
  }, [activeInstance, activeBox, effectiveNextCursor, loadingMore, sinceIso, showActionToast]);

  const mergedMessages = useMemo(() => {
    const base = messagesQuery.data?.messages ?? [];
    const seen = new Set<string>();
    const combined: MessageSummary[] = [];
    for (const item of [...base, ...extraPages]) {
      const key = messageKey(item);
      if (seen.has(key) || hiddenArchiveKeys.has(key)) continue;
      seen.add(key);
      const patch = patchedByKey[key];
      combined.push(patch ? { ...item, ...patch } : item);
    }
    return unreadOnly ? combined.filter((m) => Boolean(m.unread)) : combined;
  }, [messagesQuery.data?.messages, extraPages, hiddenArchiveKeys, patchedByKey, unreadOnly]);

  const connDotColor = !activeConnection
    ? palette.disabledFg
    : !activeConnection.enabled || activeConnection.status === "disabled"
      ? palette.disabledFg
      : activeConnection.status === "needs_reauth"
        ? palette.warn
        : activeConnection.status === "error"
          ? palette.danger
          : palette.ok;

  const syncBadge = useMemo(() => {
    if (messagesQuery.data?.offline) {
      return { color: palette.warn, label: "离线缓存" };
    }
    if (syncStatus?.state === "syncing") {
      return { color: palette.warn, label: `同步近${syncStatus.windowDays}天…` };
    }
    if (syncStatus?.state === "error") {
      return { color: palette.danger, label: "同步异常" };
    }
    if (activeConnection) {
      return { color: palette.ok, label: "已同步" };
    }
    return { color: palette.disabledFg, label: "未连接" };
  }, [messagesQuery.data?.offline, syncStatus, activeConnection, palette]);

  const handleSelectConnection = (connId: string) => {
    const connBoxes = sortFoldersByRole(
      mailboxes.filter((b) => (b.connectionId || b.id) === connId),
    );
    const inbox = connBoxes.find((b) => b.folderRole === "inbox") ?? connBoxes[0] ?? null;
    selectMailboxFolder(connId, inbox?.id ?? null);
  };

  const renderMessageRow = ({ item }: { item: MessageSummary }) => {
    const senderInfo = parseSender(item.from);
    let swipeableRef: SwipeableMethods | null = null;

    const renderRightActions = () => (
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          swipeableRef?.close();
          requestArchive(item);
        }}
        style={[styles.swipeArchiveAction, { backgroundColor: palette.accent }]}
      >
        <AppIcon name="archive" size={18} color={palette.accentPrimaryFg} />
        <Text style={[styles.swipeActionText, { color: palette.accentPrimaryFg }]}>归档</Text>
      </Pressable>
    );

    const renderLeftActions = () => (
      <View style={styles.swipeLeftGroup}>
        {item.unread ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              swipeableRef?.close();
              void handleQuickOrganize(item, "mark_read");
            }}
            style={[styles.swipeMiniAction, { backgroundColor: palette.info }]}
          >
            <AppIcon name="check" size={16} color="#ffffff" />
            <Text style={styles.swipeMiniText}>已读</Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            swipeableRef?.close();
            void handleQuickOrganize(item, item.starred ? "unstar" : "star");
          }}
          style={[styles.swipeMiniAction, { backgroundColor: palette.warn }]}
        >
          <AppIcon name="star" size={16} color="#ffffff" />
          <Text style={styles.swipeMiniText}>{item.starred ? "取消" : "星标"}</Text>
        </Pressable>
      </View>
    );

    return (
      <ReanimatedSwipeable
        ref={(ref) => {
          swipeableRef = ref;
        }}
        friction={2}
        rightThreshold={54}
        overshootRight={false}
        overshootLeft={false}
        renderRightActions={renderRightActions}
        renderLeftActions={renderLeftActions}
        onSwipeableOpen={(direction) => {
          if (direction === "right") {
            swipeableRef?.close();
            requestArchive(item);
          }
        }}
      >
        <Pressable
          accessibilityRole="button"
          onPress={() =>
            router.push({
              pathname: "/mail/[id]",
              params: { id: item.id, mailboxId: item.mailboxId },
            })
          }
          style={({ pressed }) => [
            styles.msgCard,
            {
              backgroundColor: palette.card,
              borderColor: item.unread ? palette.accentBorder : palette.layoutBorder,
              opacity: pressed ? 0.92 : 1,
            },
          ]}
        >
          <View style={styles.msgTopRow}>
            <View style={styles.senderRow}>
              {item.unread ? (
                <View style={[styles.unreadDot, { backgroundColor: palette.accent }]} />
              ) : null}
              <Text
                numberOfLines={1}
                style={[
                  styles.senderText,
                  { color: palette.ink, fontWeight: item.unread ? "800" : "600" },
                ]}
              >
                {senderInfo.name || senderInfo.email}
              </Text>
            </View>
            <Text style={[styles.timeText, { color: palette.muted }]}>
              {formatShortTime(item.receivedAt)}
            </Text>
          </View>

          <View style={styles.msgSubjectRow}>
            <Text
              numberOfLines={2}
              style={[
                styles.subjectText,
                { color: palette.ink, fontWeight: item.unread ? "700" : "500" },
              ]}
            >
              {item.subject || "（无主题）"}
            </Text>
          </View>

          <View style={styles.msgFooterRow}>
            <View style={styles.msgFlags}>
              {item.attachments?.length ? (
                <View style={[styles.miniFlag, { backgroundColor: palette.surfaceSubtle }]}>
                  <AppIcon name="paperclip" size={12} color={palette.muted} />
                  <Text style={[styles.miniFlagText, { color: palette.muted }]}>
                    {item.attachments.length}
                  </Text>
                </View>
              ) : null}
              {item.starred ? (
                <View style={[styles.miniFlag, { backgroundColor: palette.warnBg }]}>
                  <AppIcon name="star" size={12} color={palette.warn} />
                  <Text style={[styles.miniFlagText, { color: palette.warn }]}>星标</Text>
                </View>
              ) : null}
            </View>

            <View style={styles.quickActionRow}>
              {item.unread ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="标为已读"
                  hitSlop={6}
                  onPress={(e) => {
                    e.stopPropagation();
                    void handleQuickOrganize(item, "mark_read");
                  }}
                  style={[styles.quickBtn, { backgroundColor: palette.surfaceSubtle }]}
                >
                  <AppIcon name="check" size={14} color={palette.accent} />
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={item.starred ? "取消星标" : "星标"}
                hitSlop={6}
                onPress={(e) => {
                  e.stopPropagation();
                  void handleQuickOrganize(item, item.starred ? "unstar" : "star");
                }}
                style={[
                  styles.quickBtn,
                  { backgroundColor: item.starred ? palette.warnBg : palette.surfaceSubtle },
                ]}
              >
                <AppIcon name="star" size={14} color={item.starred ? palette.warn : palette.muted} />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="归档"
                hitSlop={6}
                onPress={(e) => {
                  e.stopPropagation();
                  requestArchive(item);
                }}
                style={[styles.quickBtn, { backgroundColor: palette.surfaceSubtle }]}
              >
                <AppIcon name="archive" size={14} color={palette.muted} />
              </Pressable>
            </View>
          </View>
        </Pressable>
      </ReanimatedSwipeable>
    );
  };

  const rangeChoices: Array<{ value: DateRangeOption; label: string }> = [
    { value: "7", label: "近 7 天" },
    { value: "30", label: "近 30 天" },
    { value: "all", label: "全部" },
  ];

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]} edges={["top"]}>
      {/* Header */}
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          onPress={() => setSheetOpen(true)}
          style={[
            styles.mailboxPill,
            { backgroundColor: palette.card, borderColor: palette.layoutBorder },
          ]}
        >
          <View style={[styles.liveDot, { backgroundColor: connDotColor }]} />
          <Text numberOfLines={1} style={[styles.mailboxPillText, { color: palette.ink }]}>
            {activeConnection
              ? `${activeConnection.address} · ${activeBox ? resolveFolderLabel(activeBox) : "收件箱"}`
              : "未连接邮箱"}
          </Text>
          <AppIcon name="chevron-down" size={16} color={palette.muted} />
        </Pressable>

        <View style={styles.headerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="搜索邮件"
            onPress={() => router.push("/search")}
            style={[
              styles.iconBtn,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <AppIcon name="search" size={18} color={palette.ink} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新建草稿"
            onPress={() => router.push("/compose")}
            style={[
              styles.iconBtn,
              { backgroundColor: palette.accent, borderColor: palette.accent },
            ]}
          >
            <AppIcon name="plus" size={18} color={palette.accentPrimaryFg} />
          </Pressable>
        </View>
      </View>

      {/* Compact single filter strip */}
      <View style={styles.filterStrip}>
        <View style={styles.filterLeft}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: unreadOnly }}
            onPress={() => setUnreadOnly((v) => !v)}
            style={[
              styles.filterChip,
              {
                backgroundColor: unreadOnly ? palette.accentSelected : palette.card,
                borderColor: unreadOnly ? palette.accentBorder : palette.layoutBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.filterChipText,
                { color: unreadOnly ? palette.accentInk : palette.muted },
              ]}
            >
              未读
            </Text>
          </Pressable>

          <View
            style={[
              styles.rangeGroup,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            {rangeChoices.map((opt) => {
              const active = range === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setRange(opt.value)}
                  style={[
                    styles.rangeBtn,
                    active && { backgroundColor: palette.accentSelected },
                  ]}
                >
                  <Text
                    style={[
                      styles.rangeText,
                      { color: active ? palette.accentInk : palette.muted },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.syncStatusWrap}>
          <View style={[styles.syncDot, { backgroundColor: syncBadge.color }]} />
          <Text numberOfLines={1} style={[styles.syncText, { color: palette.muted }]}>
            {syncBadge.label}
          </Text>
        </View>
      </View>

      {/* Urgent <5 min pending draft banner */}
      {urgentBannerInfo ? (
        <Pressable
          accessibilityRole="button"
          onPress={() =>
            router.push({
              pathname: "/gate/[draftId]",
              params: { draftId: urgentBannerInfo.draft.id },
            })
          }
          style={[
            styles.urgentBanner,
            { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
          ]}
        >
          <AppIcon name="shield" size={17} color={palette.danger} />
          <Text numberOfLines={1} style={[styles.urgentText, { color: palette.danger }]}>
            {`紧急待确认 · ${formatCountdownMmSs(urgentBannerInfo.remainingMs)} 后过期 · ${
              urgentBannerInfo.draft.subject || "点击进入闸门"
            }`}
          </Text>
          <AppIcon name="chevrons-right" size={16} color={palette.danger} />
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
            离线只读模式：展示本地 SQLite 缓存摘要头（不含正文）
          </Text>
        </View>
      ) : null}

      {messagesQuery.isLoading || (mailboxesQuery.isLoading && mailboxes.length === 0) ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={palette.accent} />
          <Text style={[styles.centerSub, { color: palette.muted }]}>正在同步邮件摘要头…</Text>
        </View>
      ) : messagesQuery.isError ? (
        <View style={styles.centerBox}>
          <AppIcon name="warn" size={28} color={palette.danger} />
          <Text style={[styles.centerTitle, { color: palette.ink }]}>读取邮件列表失败</Text>
          <Text style={[styles.centerSub, { color: palette.muted }]}>
            {messagesQuery.error instanceof Error ? messagesQuery.error.message : "请稍后重试"}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void handleRefresh()}
            style={[styles.ctaBtn, { backgroundColor: palette.accent }]}
          >
            <Text style={[styles.ctaBtnText, { color: palette.accentPrimaryFg }]}>重试</Text>
          </Pressable>
        </View>
      ) : (
        <FlatList
          data={mergedMessages}
          keyExtractor={(item) => messageKey(item)}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={manualRefreshing}
              onRefresh={() => void handleRefresh()}
              tintColor={palette.accent}
            />
          }
          renderItem={renderMessageRow}
          ListFooterComponent={
            effectiveNextCursor ? (
              <Pressable
                accessibilityRole="button"
                disabled={loadingMore}
                onPress={() => void handleLoadMore()}
                style={[
                  styles.loadMoreBtn,
                  { backgroundColor: palette.card, borderColor: palette.layoutBorder },
                ]}
              >
                {loadingMore ? (
                  <ActivityIndicator size="small" color={palette.accent} />
                ) : (
                  <Text style={[styles.loadMoreText, { color: palette.accent }]}>加载更多</Text>
                )}
              </Pressable>
            ) : null
          }
          ListEmptyComponent={
            <View
              style={[
                styles.emptyCard,
                { backgroundColor: palette.card, borderColor: palette.layoutBorder },
              ]}
            >
              <AppIcon name="inbox" size={30} color={palette.muted} />
              <Text style={[styles.centerTitle, { color: palette.ink }]}>
                {connections.length === 0 ? "尚未连接邮箱" : "当前列表为空"}
              </Text>
              <Text style={[styles.centerSub, { color: palette.muted }]}>
                {connections.length === 0
                  ? "连接 IMAP、Microsoft 365 或 Gmail 后即可收发邮件与核对 AI 草稿。"
                  : unreadOnly
                    ? "当前时间窗口下没有未读邮件。"
                    : "当前文件夹在该时间范围内没有邮件。"}
              </Text>
              {connections.length === 0 ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => router.push("/mailboxes")}
                  style={[styles.ctaBtn, { backgroundColor: palette.accent }]}
                >
                  <Text style={[styles.ctaBtnText, { color: palette.accentPrimaryFg }]}>
                    管理邮箱连接
                  </Text>
                </Pressable>
              ) : null}
            </View>
          }
        />
      )}

      {/* 4-second Archive Undo Toast */}
      {undoBanner ? (
        <View
          style={[
            styles.undoToast,
            {
              bottom: Math.max(14, insets.bottom > 0 ? 14 : 12),
              backgroundColor: palette.ink,
            },
          ]}
        >
          <Text numberOfLines={1} style={[styles.undoText, { color: palette.card }]}>
            已归档「{undoBanner.message.subject || "（无主题）"}」
          </Text>
          <Pressable accessibilityRole="button" onPress={handleUndoArchive} style={styles.undoBtn}>
            <Text style={[styles.undoBtnText, { color: palette.accentBorder }]}>撤销</Text>
          </Pressable>
        </View>
      ) : actionToast ? (
        <View
          style={[
            styles.undoToast,
            {
              bottom: 14,
              backgroundColor: actionToast.isError ? palette.danger : palette.ink,
            },
          ]}
        >
          <Text numberOfLines={1} style={[styles.undoText, { color: "#ffffff" }]}>
            {actionToast.text}
          </Text>
        </View>
      ) : null}

      <ConnectionFolderSheet
        visible={sheetOpen}
        connections={connections}
        activeConnectionId={activeConnection?.id ?? null}
        folders={connectionFolders}
        activeMailboxId={activeBox?.id ?? null}
        onSelectConnection={handleSelectConnection}
        onSelectFolder={(mailboxId) => selectMailboxFolder(activeConnection?.id ?? null, mailboxId)}
        onManageConnections={() => router.push("/mailboxes")}
        onClose={() => setSheetOpen(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  mailboxPill: {
    flex: 1,
    minHeight: 42,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 13,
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
    fontSize: 13,
    fontWeight: "700",
  },
  headerActions: {
    flexDirection: "row",
    gap: 8,
  },
  iconBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  filterStrip: {
    paddingHorizontal: 16,
    paddingBottom: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  filterLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
  },
  filterChip: {
    minHeight: 32,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 11,
    justifyContent: "center",
    alignItems: "center",
  },
  filterChipText: {
    fontSize: 12,
    fontWeight: "700",
  },
  rangeGroup: {
    flexDirection: "row",
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  rangeBtn: {
    minHeight: 26,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 8,
    justifyContent: "center",
    alignItems: "center",
  },
  rangeText: {
    fontSize: 11,
    fontWeight: "700",
  },
  syncStatusWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: 96,
  },
  syncDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  syncText: {
    fontSize: 11,
    fontWeight: "600",
  },
  urgentBanner: {
    marginHorizontal: 16,
    marginBottom: 8,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  urgentText: {
    flex: 1,
    fontSize: 12,
    fontWeight: "800",
    fontVariant: ["tabular-nums"],
  },
  offlineStrip: {
    marginHorizontal: 16,
    marginBottom: 8,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  offlineText: {
    fontSize: 12,
  },
  listContent: {
    paddingHorizontal: 16,
    paddingBottom: 84,
    gap: 8,
  },
  msgCard: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 13,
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
  },
  timeText: {
    fontSize: 12,
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  msgSubjectRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  subjectText: {
    flex: 1,
    fontSize: 14,
    lineHeight: 20,
  },
  msgFooterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 2,
  },
  msgFlags: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  miniFlag: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 7,
    paddingVertical: 2,
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  miniFlagText: {
    fontSize: 11,
    fontWeight: "600",
  },
  quickActionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  quickBtn: {
    width: 30,
    height: 28,
    borderRadius: RADIUS.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  swipeArchiveAction: {
    width: 82,
    borderRadius: RADIUS.md,
    marginLeft: 8,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  swipeActionText: {
    fontSize: 12,
    fontWeight: "700",
  },
  swipeLeftGroup: {
    flexDirection: "row",
    gap: 6,
    marginRight: 8,
  },
  swipeMiniAction: {
    width: 66,
    borderRadius: RADIUS.md,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  swipeMiniText: {
    color: "#ffffff",
    fontSize: 11,
    fontWeight: "700",
  },
  loadMoreBtn: {
    minHeight: 44,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 6,
  },
  loadMoreText: {
    fontSize: 14,
    fontWeight: "700",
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
    gap: 10,
    marginTop: 12,
  },
  centerTitle: { fontSize: 16, fontWeight: "700" },
  centerSub: { fontSize: 13, textAlign: "center", lineHeight: 19 },
  ctaBtn: {
    minHeight: 42,
    borderRadius: RADIUS.md,
    paddingHorizontal: 18,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4,
  },
  ctaBtnText: {
    fontSize: 14,
    fontWeight: "700",
  },
  undoToast: {
    position: "absolute",
    left: 16,
    right: 16,
    borderRadius: RADIUS.md,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    shadowColor: "#000000",
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 5,
  },
  undoText: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  undoBtn: {
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  undoBtnText: {
    fontSize: 14,
    fontWeight: "800",
  },
});
