import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { mobileApi, type MessageSummary } from "@/api/client";
import { AppIcon } from "@/components/AppIcon";
import { formatShortTime, parseSender, resolveFolderLabel } from "@/mail/mail-utils";
import { useActiveInstance, useAppStore } from "@/state/app-store";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

type DateWindow = "7" | "30" | "all";
const SEARCH_LIMIT = 25;

export default function SearchScreen() {
  const palette = useTheme();
  const router = useRouter();
  const activeInstance = useActiveInstance();
  const selectedMailboxId = useAppStore((s) => s.selectedMailboxId);

  const [queryInput, setQueryInput] = useState("");
  const [senderInput, setSenderInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [debouncedSender, setDebouncedSender] = useState("");
  const [scopeMode, setScopeMode] = useState<"all" | "current">(
    selectedMailboxId ? "current" : "all",
  );
  const [includeBody, setIncludeBody] = useState(false);
  const [dateWindow, setDateWindow] = useState<DateWindow>("30");
  const [extraMessages, setExtraMessages] = useState<MessageSummary[]>([]);
  const [overrideCursor, setOverrideCursor] = useState<string | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(queryInput.trim());
      setDebouncedSender(senderInput.trim());
    }, 320);
    return () => clearTimeout(timer);
  }, [queryInput, senderInput]);

  const mailboxesQuery = useQuery({
    queryKey: ["mailboxes", activeInstance?.id ?? "none"],
    enabled: Boolean(activeInstance),
    queryFn: async () => {
      if (!activeInstance) return [];
      return mobileApi.listMailboxes(activeInstance.id);
    },
  });

  const currentMailbox = useMemo(
    () => (mailboxesQuery.data ?? []).find((b) => b.id === selectedMailboxId) ?? null,
    [mailboxesQuery.data, selectedMailboxId],
  );

  const effectiveMailboxId =
    scopeMode === "current" && selectedMailboxId ? selectedMailboxId : undefined;

  const sinceIso = useMemo(() => {
    if (dateWindow === "all") return undefined;
    const d = new Date();
    d.setDate(d.getDate() - Number(dateWindow));
    return d.toISOString();
  }, [dateWindow]);

  const hasSearchTrigger =
    Boolean(debouncedQuery) ||
    Boolean(debouncedSender) ||
    Boolean(effectiveMailboxId) ||
    dateWindow !== "all";

  const searchQuery = useQuery({
    queryKey: [
      "mail-search",
      activeInstance?.id ?? "none",
      debouncedQuery,
      debouncedSender,
      effectiveMailboxId ?? "all",
      includeBody ? "1" : "0",
      dateWindow,
    ],
    enabled: Boolean(activeInstance) && hasSearchTrigger,
    queryFn: async () => {
      if (!activeInstance) {
        return { messages: [], nextCursor: null, matchScope: "", mailboxErrors: [] };
      }
      return mobileApi.searchMessages(activeInstance.id, {
        query: debouncedQuery || undefined,
        sender: debouncedSender || undefined,
        mailboxId: effectiveMailboxId,
        includeBody,
        since: sinceIso,
        limit: SEARCH_LIMIT,
      });
    },
  });

  useEffect(() => {
    setExtraMessages([]);
    setOverrideCursor(undefined);
  }, [debouncedQuery, debouncedSender, effectiveMailboxId, includeBody, dateWindow]);

  const effectiveNextCursor =
    overrideCursor !== undefined ? overrideCursor : (searchQuery.data?.nextCursor ?? null);

  const handleLoadMore = async () => {
    if (!activeInstance || !effectiveNextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await mobileApi.searchMessages(activeInstance.id, {
        query: debouncedQuery || undefined,
        sender: debouncedSender || undefined,
        mailboxId: effectiveMailboxId,
        includeBody,
        since: sinceIso,
        cursor: effectiveNextCursor,
        limit: SEARCH_LIMIT,
      });
      setExtraMessages((prev) => [...prev, ...res.messages]);
      setOverrideCursor(res.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  };

  const results = useMemo(() => {
    const base = searchQuery.data?.messages ?? [];
    const seen = new Set<string>();
    const out: MessageSummary[] = [];
    for (const msg of [...base, ...extraMessages]) {
      const key = `${msg.mailboxId}::${msg.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(msg);
    }
    return out;
  }, [searchQuery.data?.messages, extraMessages]);

  const dateOptions: Array<{ value: DateWindow; label: string }> = [
    { value: "7", label: "近 7 天" },
    { value: "30", label: "近 30 天" },
    { value: "all", label: "全部" },
  ];

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]} edges={["top"]}>
      {/* Top Bar */}
      <View
        style={[
          styles.topBar,
          { backgroundColor: palette.card, borderBottomColor: palette.layoutBorder },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回"
          onPress={() => router.back()}
          style={styles.backBtn}
        >
          <AppIcon name="back" size={20} color={palette.ink} />
        </Pressable>

        <View
          style={[
            styles.searchBox,
            { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
          ]}
        >
          <AppIcon name="search" size={16} color={palette.muted} />
          <TextInput
            value={queryInput}
            onChangeText={setQueryInput}
            placeholder={includeBody ? "搜索主题、发件人或正文…" : "搜索主题或发件人…"}
            placeholderTextColor={palette.disabledFg}
            returnKeyType="search"
            autoFocus
            onSubmitEditing={() => {
              setDebouncedQuery(queryInput.trim());
              setDebouncedSender(senderInput.trim());
            }}
            style={[styles.searchInput, { color: palette.ink }]}
          />
          {queryInput.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="清空关键词"
              onPress={() => {
                setQueryInput("");
                setDebouncedQuery("");
              }}
            >
              <AppIcon name="close" size={15} color={palette.muted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Filters */}
      <View
        style={[
          styles.filtersCard,
          { backgroundColor: palette.card, borderBottomColor: palette.layoutBorder },
        ]}
      >
        {/* Mailbox scope chips + Date window */}
        <View style={styles.chipLine}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: scopeMode === "all" }}
            onPress={() => setScopeMode("all")}
            style={[
              styles.chip,
              {
                backgroundColor: scopeMode === "all" ? palette.accentSelected : palette.surfaceSubtle,
                borderColor: scopeMode === "all" ? palette.accentBorder : palette.layoutBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.chipText,
                { color: scopeMode === "all" ? palette.accentInk : palette.muted },
              ]}
            >
              全部连接
            </Text>
          </Pressable>

          {selectedMailboxId ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: scopeMode === "current" }}
              onPress={() => setScopeMode("current")}
              style={[
                styles.chip,
                {
                  backgroundColor:
                    scopeMode === "current" ? palette.accentSelected : palette.surfaceSubtle,
                  borderColor:
                    scopeMode === "current" ? palette.accentBorder : palette.layoutBorder,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.chipText,
                  { color: scopeMode === "current" ? palette.accentInk : palette.muted },
                ]}
              >
                {currentMailbox ? resolveFolderLabel(currentMailbox) : "当前文件夹"}
              </Text>
            </Pressable>
          ) : null}

          <View style={styles.chipSpacer} />

          {dateOptions.map((opt) => {
            const active = dateWindow === opt.value;
            return (
              <Pressable
                key={opt.value}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setDateWindow(opt.value)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: active ? palette.accentSelected : palette.surfaceSubtle,
                    borderColor: active ? palette.accentBorder : palette.layoutBorder,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    { color: active ? palette.accentInk : palette.muted },
                  ]}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Sender filter + includeBody toggle */}
        <View style={styles.secondFilterRow}>
          <View
            style={[
              styles.senderInputWrap,
              { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
            ]}
          >
            <AppIcon name="user" size={14} color={palette.muted} />
            <TextInput
              value={senderInput}
              onChangeText={setSenderInput}
              placeholder="发件人过滤（邮箱或域名）"
              placeholderTextColor={palette.disabledFg}
              autoCapitalize="none"
              keyboardType="email-address"
              returnKeyType="search"
              onSubmitEditing={() => setDebouncedSender(senderInput.trim())}
              style={[styles.senderInput, { color: palette.ink }]}
            />
          </View>

          <View style={styles.bodyToggleWrap}>
            <Text style={[styles.bodyToggleLabel, { color: palette.ink }]}>含正文扫描</Text>
            <Switch
              value={includeBody}
              onValueChange={setIncludeBody}
              trackColor={{ false: palette.uiBorder, true: palette.accent }}
            />
          </View>
        </View>

        <Text style={[styles.scopeHint, { color: palette.muted }]}>
          {searchQuery.data?.matchScope
            ? `匹配范围：${searchQuery.data.matchScope}`
            : includeBody
              ? "将逐封扫描正文（较耗时）"
              : "当前仅检索主题与发件人"}
        </Text>
      </View>

      {searchQuery.data?.mailboxErrors?.length ? (
        <View
          style={[
            styles.errStrip,
            { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
          ]}
        >
          {searchQuery.data.mailboxErrors.map((err) => (
            <Text key={err.mailboxId} style={[styles.errStripText, { color: palette.danger }]}>
              {err.mailboxId}：{err.message}
            </Text>
          ))}
        </View>
      ) : null}

      {searchQuery.isLoading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={palette.accent} />
          <Text style={[styles.centerSub, { color: palette.muted }]}>
            {includeBody ? "正在扫描正文与摘要…" : "正在检索邮件…"}
          </Text>
        </View>
      ) : searchQuery.isError ? (
        <View style={styles.centerBox}>
          <AppIcon name="warn" size={28} color={palette.danger} />
          <Text style={[styles.centerTitle, { color: palette.ink }]}>搜索失败</Text>
          <Text style={[styles.centerSub, { color: palette.muted }]}>
            {searchQuery.error instanceof Error ? searchQuery.error.message : "请稍后重试"}
          </Text>
        </View>
      ) : (
        <FlatList
          data={results}
          keyExtractor={(item) => `${item.mailboxId}::${item.id}`}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          renderItem={({ item }) => {
            const s = parseSender(item.from);
            return (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  router.push({
                    pathname: "/mail/[id]",
                    params: { id: item.id, mailboxId: item.mailboxId },
                  })
                }
                style={({ pressed }) => [
                  styles.resultCard,
                  {
                    backgroundColor: palette.card,
                    borderColor: item.unread ? palette.accentBorder : palette.layoutBorder,
                    opacity: pressed ? 0.9 : 1,
                  },
                ]}
              >
                <View style={styles.resultTop}>
                  <View style={styles.senderLine}>
                    {item.unread ? (
                      <View style={[styles.unreadDot, { backgroundColor: palette.accent }]} />
                    ) : null}
                    <Text numberOfLines={1} style={[styles.senderText, { color: palette.ink }]}>
                      {s.name || s.email}
                    </Text>
                  </View>
                  <Text style={[styles.timeText, { color: palette.muted }]}>
                    {formatShortTime(item.receivedAt)}
                  </Text>
                </View>
                <View style={styles.subjectRow}>
                  <Text numberOfLines={2} style={[styles.subjectText, { color: palette.ink }]}>
                    {item.subject || "（无主题）"}
                  </Text>
                  {item.attachments?.length ? (
                    <AppIcon name="paperclip" size={14} color={palette.muted} />
                  ) : null}
                </View>
              </Pressable>
            );
          }}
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
                  <Text style={[styles.loadMoreText, { color: palette.accent }]}>加载更多结果</Text>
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
              <AppIcon name="search" size={28} color={palette.muted} />
              <Text style={[styles.centerTitle, { color: palette.ink }]}>未找到匹配邮件</Text>
              <Text style={[styles.centerSub, { color: palette.muted }]}>
                可调整关键词、扩大日期范围或开启「含正文扫描」。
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
  topBar: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  backBtn: {
    width: 38,
    height: 38,
    alignItems: "center",
    justifyContent: "center",
  },
  searchBox: {
    flex: 1,
    minHeight: 40,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 6,
  },
  filtersCard: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 8,
  },
  chipLine: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  chipSpacer: {
    flex: 1,
  },
  chip: {
    minHeight: 30,
    maxWidth: 130,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  chipText: {
    fontSize: 12,
    fontWeight: "700",
  },
  secondFilterRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  senderInputWrap: {
    flex: 1,
    minHeight: 38,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  senderInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 5,
  },
  bodyToggleWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  bodyToggleLabel: {
    fontSize: 12,
    fontWeight: "700",
  },
  scopeHint: {
    fontSize: 11,
  },
  errStrip: {
    margin: 12,
    marginBottom: 0,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    padding: 10,
    gap: 4,
  },
  errStripText: {
    fontSize: 12,
  },
  centerBox: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 28,
    gap: 10,
  },
  centerTitle: { fontSize: 16, fontWeight: "700" },
  centerSub: { fontSize: 13, textAlign: "center", lineHeight: 19 },
  listContent: {
    padding: 14,
    paddingBottom: 28,
    gap: 8,
  },
  resultCard: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 13,
    gap: 6,
  },
  resultTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  senderLine: {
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
  },
  subjectRow: {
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
  loadMoreBtn: {
    minHeight: 44,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4,
  },
  loadMoreText: {
    fontSize: 14,
    fontWeight: "700",
  },
  emptyCard: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 28,
    alignItems: "center",
    gap: 8,
    marginTop: 10,
  },
});
