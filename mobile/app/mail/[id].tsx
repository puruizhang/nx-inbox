import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Clipboard,
  Linking,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { useQuery } from "@tanstack/react-query";
import * as FileSystem from "expo-file-system";
import { useLocalSearchParams, useRouter } from "expo-router";
import * as Sharing from "expo-sharing";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { parsePlainBlocks, type PlainBlock } from "@contract/plain-mail";
import type { MailboxId, OrganizeAction } from "@contract/index";
import { mobileApi, type MailboxItem, type PresentedMessage } from "@/api/client";
import { extractEmailAddress } from "@/api/url-and-gate-utils";
import { AppIcon } from "@/components/AppIcon";
import { deleteCachedMessageHeader, listCachedMailboxes } from "@/db/sqlite";
import {
  buildSandboxedMailHtml,
  canDownloadAttachment,
  createIdempotencyKey,
  fileExtensionBadge,
  formatBytes,
  formatFullTime,
  formatSmartTime,
  friendlyMailLabel,
  isAllowedExternalUrl,
  parseSender,
  resolveFolderLabel,
  sortFoldersByRole,
} from "@/mail/mail-utils";
import { useActiveInstance, useAppStore } from "@/state/app-store";
import { messageDetailQueryKey, queryClient } from "@/state/query-client";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

function safeDecodeParam(raw: string | string[] | undefined): string {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (!first) return "";
  try {
    return decodeURIComponent(first);
  } catch {
    return first;
  }
}

export default function ReadMailScreen() {
  const palette = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const params = useLocalSearchParams<{ id: string; mailboxId?: string }>();
  const messageId = safeDecodeParam(params.id);
  const queryMailboxId = safeDecodeParam(params.mailboxId) || undefined;

  const activeInstance = useActiveInstance();
  const setComposeHandoff = useAppStore((s) => s.setComposeHandoff);

  const [viewMode, setViewMode] = useState<"html" | "text">("html");
  const [showDetails, setShowDetails] = useState(false);
  const [expandedQuotes, setExpandedQuotes] = useState<Record<number, boolean>>({});
  const [moreSheetOpen, setMoreSheetOpen] = useState(false);
  const [organizingAction, setOrganizingAction] = useState<string | null>(null);
  const [downloadingIndex, setDownloadingIndex] = useState<number | null>(null);
  const [calendarSubmitting, setCalendarSubmitting] = useState<"accept" | "tentative" | "decline" | null>(null);
  const [copiedSender, setCopiedSender] = useState(false);
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null);
  const [webExpanded, setWebExpanded] = useState(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = (text: string, isError = false) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ text, isError });
    toastTimerRef.current = setTimeout(() => setToast(null), 2400);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (activeInstance && messageId) {
        queryClient.removeQueries({ queryKey: messageDetailQueryKey(activeInstance.id, messageId) });
      }
    };
  }, [activeInstance, messageId]);

  const messageQuery = useQuery({
    queryKey: messageDetailQueryKey(activeInstance?.id ?? "none", messageId),
    enabled: Boolean(activeInstance) && Boolean(messageId),
    gcTime: 0,
    staleTime: 0,
    queryFn: async () => {
      if (!activeInstance) throw new Error("未连接服务器实例");
      return mobileApi.getMessage(activeInstance.id, messageId, queryMailboxId);
    },
  });

  const message = messageQuery.data ?? null;

  useEffect(() => {
    if (!message) return;
    setViewMode(message.html?.trim() ? "html" : "text");
    setExpandedQuotes({});
    setShowDetails(false);
  }, [message?.id]);

  const threadQuery = useQuery({
    queryKey: ["message-thread", activeInstance?.id ?? "none", messageId, message?.mailboxId ?? queryMailboxId ?? ""],
    enabled: Boolean(activeInstance) && Boolean(messageId) && Boolean(message),
    gcTime: 0,
    queryFn: async () => {
      if (!activeInstance) return [];
      return mobileApi.getThread(activeInstance.id, messageId, message?.mailboxId ?? queryMailboxId);
    },
  });

  const mailboxesQuery = useQuery({
    queryKey: ["mailboxes", activeInstance?.id ?? "none"],
    enabled: Boolean(activeInstance),
    queryFn: async () => {
      if (!activeInstance) return [];
      try {
        return await mobileApi.listMailboxes(activeInstance.id);
      } catch {
        const cached = await listCachedMailboxes(activeInstance.id);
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
    },
  });

  const moveFolders = useMemo(() => {
    const allBoxes = mailboxesQuery.data ?? [];
    const targetMailboxId = message?.mailboxId ?? queryMailboxId ?? "";
    const current = allBoxes.find((b) => b.id === targetMailboxId);
    if (!current) return [];
    const siblings = current.connectionId
      ? allBoxes.filter((b) => b.connectionId === current.connectionId && b.id !== current.id)
      : allBoxes.filter((b) => b.address === current.address && b.id !== current.id);
    return sortFoldersByRole(siblings);
  }, [mailboxesQuery.data, message?.mailboxId, queryMailboxId]);

  const sender = useMemo(() => parseSender(message?.from ?? ""), [message?.from]);

  const visibleLabels = useMemo(
    () => [...new Set((message?.labels ?? []).filter(Boolean).map(friendlyMailLabel))],
    [message?.labels],
  );

  const hasHtml = Boolean(message?.html?.trim());
  const hasText = Boolean(message?.text?.trim());
  const canToggleMode = hasHtml && hasText;
  const showHtml = hasHtml && (viewMode === "html" || !hasText);

  const sandboxedHtml = useMemo(() => {
    if (!message?.html?.trim()) return "";
    return buildSandboxedMailHtml(message.html, palette.scheme === "dark");
  }, [message?.html, palette.scheme]);

  const plainBlocks = useMemo<PlainBlock[]>(
    () => parsePlainBlocks(message?.text ?? ""),
    [message?.text],
  );

  const thread = threadQuery.data ?? [];

  const goBackToInbox = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/(tabs)/inbox");
    }
  };

  const handleCopySender = () => {
    if (!sender.email) return;
    try {
      Clipboard.setString(sender.email);
      setCopiedSender(true);
      showToast(`已复制 ${sender.email}`);
      setTimeout(() => setCopiedSender(false), 1600);
    } catch {
      showToast("当前设备不支持剪贴板复制，请长按地址复制", true);
    }
  };

  const handleOpenExternalUrl = (url: string) => {
    if (!isAllowedExternalUrl(url)) {
      showToast("已拦截不安全链接协议", true);
      return;
    }
    void Linking.openURL(url).catch(() => {
      showToast("无法打开外部链接", true);
    });
  };

  const handleOrganize = async (action: OrganizeAction, destinationMailboxId?: string) => {
    if (!activeInstance || !message || organizingAction) return;
    setOrganizingAction(action);
    try {
      await mobileApi.organizeMessage(activeInstance.id, message.id, {
        mailboxId: message.mailboxId,
        action,
        ...(destinationMailboxId ? { destinationMailboxId } : {}),
      });
      if (action === "archive" || action === "junk" || action === "move") {
        await deleteCachedMessageHeader(activeInstance.id, message.id).catch(() => undefined);
      }
      void queryClient.invalidateQueries({ queryKey: ["inbox-headers"] });
      if (action === "mark_read" || action === "star" || action === "unstar") {
        const patch: Partial<PresentedMessage> =
          action === "mark_read" ? { unread: false } : { starred: action === "star" };
        queryClient.setQueryData(
          messageDetailQueryKey(activeInstance.id, messageId),
          { ...message, ...patch },
        );
        showToast(
          action === "mark_read" ? "已标为已读" : action === "star" ? "已添加星标" : "已取消星标",
        );
      } else {
        setMoreSheetOpen(false);
        goBackToInbox();
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "操作失败", true);
    } finally {
      setOrganizingAction(null);
    }
  };

  const handleCalendarReply = async (response: "accept" | "tentative" | "decline") => {
    if (!activeInstance || !message || calendarSubmitting) return;
    setCalendarSubmitting(response);
    try {
      const prepared = await mobileApi.replyCalendar(activeInstance.id, {
        messageId: message.id,
        mailboxId: message.mailboxId,
        response,
        idempotency_key: createIdempotencyKey(),
      });
      void queryClient.invalidateQueries({ queryKey: ["gate-queue"] });
      router.push({
        pathname: "/gate/[draftId]",
        params: { draftId: prepared.draftId },
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "生成日历回执草稿失败", true);
    } finally {
      setCalendarSubmitting(null);
    }
  };

  const handleDownloadAttachment = async (
    att: NonNullable<PresentedMessage["attachments"]>[number],
    fallbackIndex: number,
  ) => {
    if (!activeInstance || !message || downloadingIndex !== null) return;
    const check = canDownloadAttachment(att);
    if (!check.allowed) {
      showToast(check.reason ?? "禁止下载该附件", true);
      return;
    }
    const index = att.index ?? fallbackIndex;
    setDownloadingIndex(index);
    let downloadedUri: string | null = null;
    try {
      const downloaded = await mobileApi.downloadAttachmentToCache(activeInstance.id, {
        messageId: message.id,
        mailboxId: message.mailboxId,
        index,
        fileName: att.name,
      });
      downloadedUri = downloaded.uri;
      const canShare = await Sharing.isAvailableAsync();
      if (!canShare) {
        showToast("当前设备不支持文件分享/导出", true);
        return;
      }
      await Sharing.shareAsync(downloaded.uri, {
        mimeType: downloaded.mimeType,
        dialogTitle: att.name,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "附件下载失败", true);
    } finally {
      if (downloadedUri) {
        await FileSystem.deleteAsync(downloadedUri, { idempotent: true }).catch(() => undefined);
      }
      setDownloadingIndex(null);
    }
  };

  const handleReply = () => {
    if (!message) return;
    const replyAddr = extractEmailAddress(message.from) || message.from;
    const subj = /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`;
    setComposeHandoff({
      mode: "reply",
      mailboxId: message.mailboxId,
      replyToMessageId: message.id,
      to: replyAddr ? [replyAddr] : [],
      subject: subj,
      quoteText: message.text ?? "",
    });
    router.push("/compose");
  };

  const handleForward = () => {
    if (!message) return;
    const subj = /^fwd:/i.test(message.subject) ? message.subject : `Fwd: ${message.subject}`;
    setComposeHandoff({
      mode: "forward",
      mailboxId: message.mailboxId,
      sourceMessageId: message.id,
      subject: subj,
      quoteText: message.text ?? "",
      attachments: (message.attachments ?? []).map((file, idx) => ({
        index: file.index ?? idx,
        name: file.name,
        contentType: file.contentType,
        size: file.size,
        downloadable: file.downloadable,
        scan: file.scan,
      })),
    });
    router.push("/compose");
  };

  const renderPlainSegment = (
    seg: PlainBlock["lines"][number][number],
    key: number,
  ) => {
    if (seg.type === "link") {
      return (
        <Text
          key={key}
          onPress={() => handleOpenExternalUrl(seg.href)}
          style={[styles.plainLink, { color: palette.accent }]}
        >
          {seg.text}
        </Text>
      );
    }
    return <Text key={key}>{seg.text}</Text>;
  };

  const renderPlainBlock = (block: PlainBlock, bIdx: number) => {
    if (block.kind === "quote") {
      const expanded = Boolean(expandedQuotes[bIdx]);
      const previewCount = block.lines.length;
      return (
        <View
          key={bIdx}
          style={[
            styles.quoteBox,
            { backgroundColor: palette.surfaceSubtle, borderLeftColor: palette.accent },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            onPress={() =>
              setExpandedQuotes((prev) => ({ ...prev, [bIdx]: !prev[bIdx] }))
            }
            style={styles.quoteToggle}
          >
            <Text style={[styles.quoteToggleText, { color: palette.accentInk }]}>
              {expanded ? "收起引用内容" : `展开引用内容（${previewCount} 行）`}
            </Text>
            <AppIcon
              name={expanded ? "chevron-up" : "chevron-down"}
              size={14}
              color={palette.accentInk}
            />
          </Pressable>
          {expanded ? (
            <View style={styles.quoteBody}>
              {block.lines.map((line, lIdx) => (
                <Text key={lIdx} selectable style={[styles.plainLine, { color: palette.muted }]}>
                  {line.map((seg, sIdx) => renderPlainSegment(seg, sIdx))}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      );
    }

    if (block.kind === "signature") {
      return (
        <View
          key={bIdx}
          style={[styles.signatureBox, { borderTopColor: palette.layoutBorder }]}
        >
          {block.lines.map((line, lIdx) => (
            <Text key={lIdx} selectable style={[styles.signatureLine, { color: palette.muted }]}>
              {line.map((seg, sIdx) => renderPlainSegment(seg, sIdx))}
            </Text>
          ))}
        </View>
      );
    }

    return (
      <View key={bIdx} style={styles.bodyPara}>
        {block.lines.map((line, lIdx) => (
          <Text key={lIdx} selectable style={[styles.plainLine, { color: palette.ink }]}>
            {line.map((seg, sIdx) => renderPlainSegment(seg, sIdx))}
          </Text>
        ))}
      </View>
    );
  };

  const extToneStyles = (tone: ReturnType<typeof fileExtensionBadge>["tone"]) => {
    switch (tone) {
      case "rose":
        return { bg: palette.dangerBg, fg: palette.danger };
      case "emerald":
        return { bg: palette.okBg, fg: palette.ok };
      case "amber":
        return { bg: palette.warnBg, fg: palette.warn };
      case "sky":
      case "violet":
        return { bg: palette.infoBg, fg: palette.info };
      default:
        return { bg: palette.surfaceMuted, fg: palette.muted };
    }
  };

  const webViewHeight = webExpanded
    ? Math.max(520, Math.round(windowHeight * 0.72))
    : Math.max(360, Math.round(windowHeight * 0.48));

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]} edges={["top"]}>
      {/* Top Toolbar */}
      <View
        style={[
          styles.topBar,
          { backgroundColor: palette.card, borderBottomColor: palette.layoutBorder },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回收件箱"
          onPress={goBackToInbox}
          style={styles.backBtn}
        >
          <AppIcon name="back" size={20} color={palette.ink} />
          <Text style={[styles.backText, { color: palette.ink }]}>收件</Text>
        </Pressable>

        {message ? (
          <View style={styles.topTools}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="标为已读"
              disabled={Boolean(organizingAction)}
              onPress={() => void handleOrganize("mark_read")}
              style={[styles.toolBtn, { backgroundColor: palette.surfaceSubtle }]}
            >
              <AppIcon
                name="check"
                size={16}
                color={message.unread === false ? palette.muted : palette.accent}
              />
              <Text style={[styles.toolText, { color: palette.ink }]}>已读</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={message.starred ? "取消星标" : "添加星标"}
              disabled={Boolean(organizingAction)}
              onPress={() => void handleOrganize(message.starred ? "unstar" : "star")}
              style={[
                styles.toolBtn,
                { backgroundColor: message.starred ? palette.warnBg : palette.surfaceSubtle },
              ]}
            >
              <AppIcon
                name="star"
                size={16}
                color={message.starred ? palette.warn : palette.muted}
              />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="归档"
              disabled={Boolean(organizingAction)}
              onPress={() => void handleOrganize("archive")}
              style={[styles.toolBtn, { backgroundColor: palette.surfaceSubtle }]}
            >
              <AppIcon name="archive" size={16} color={palette.ink} />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="更多操作"
              disabled={Boolean(organizingAction)}
              onPress={() => setMoreSheetOpen(true)}
              style={[styles.toolBtn, { backgroundColor: palette.surfaceSubtle }]}
            >
              <AppIcon name="more" size={16} color={palette.ink} />
            </Pressable>
          </View>
        ) : null}
      </View>

      {messageQuery.isLoading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator size="large" color={palette.accent} />
          <Text style={[styles.centerSub, { color: palette.muted }]}>正在安全拉取邮件正文…</Text>
        </View>
      ) : messageQuery.isError || !message ? (
        <View style={styles.centerBox}>
          <AppIcon name="warn" size={30} color={palette.danger} />
          <Text style={[styles.centerTitle, { color: palette.ink }]}>读取邮件失败</Text>
          <Text style={[styles.centerSub, { color: palette.muted }]}>
            {messageQuery.error instanceof Error ? messageQuery.error.message : "邮件不存在或无权限查看"}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void messageQuery.refetch()}
            style={[styles.retryBtn, { backgroundColor: palette.accent }]}
          >
            <Text style={[styles.retryText, { color: palette.accentPrimaryFg }]}>重试</Text>
          </Pressable>
        </View>
      ) : (
        <>
          <ScrollView
            contentContainerStyle={styles.scrollContent}
            refreshControl={
              <RefreshControl
                refreshing={messageQuery.isRefetching}
                onRefresh={() => void messageQuery.refetch()}
                tintColor={palette.accent}
              />
            }
          >
            {/* Header Card */}
            <View
              style={[
                styles.card,
                { backgroundColor: palette.card, borderColor: palette.layoutBorder },
              ]}
            >
              <Text selectable style={[styles.subjectTitle, { color: palette.ink }]}>
                {message.subject || "（无主题）"}
              </Text>

              {visibleLabels.length > 0 ? (
                <View style={styles.chipRow}>
                  {visibleLabels.map((lbl) => (
                    <View
                      key={lbl}
                      style={[
                        styles.labelChip,
                        { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
                      ]}
                    >
                      <Text style={[styles.labelChipText, { color: palette.muted }]}>{lbl}</Text>
                    </View>
                  ))}
                </View>
              ) : null}

              <View style={styles.senderRow}>
                <View style={[styles.avatar, { backgroundColor: palette.accentSelected }]}>
                  <Text style={[styles.avatarText, { color: palette.accentInk }]}>
                    {sender.initial}
                  </Text>
                </View>

                <View style={styles.senderInfo}>
                  <View style={styles.senderLine}>
                    <Text numberOfLines={1} style={[styles.senderName, { color: palette.ink }]}>
                      {sender.name || sender.email}
                    </Text>
                    <Text style={[styles.timeText, { color: palette.muted }]}>
                      {formatSmartTime(message.receivedAt)}
                    </Text>
                  </View>

                  <View style={styles.addrCopyRow}>
                    <Text
                      selectable
                      numberOfLines={1}
                      style={[styles.senderAddr, { color: palette.muted }]}
                    >
                      {sender.email || message.from}
                    </Text>
                    {sender.email ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="复制发件人地址"
                        hitSlop={6}
                        onPress={handleCopySender}
                        style={[styles.copyChip, { backgroundColor: palette.surfaceSubtle }]}
                      >
                        <AppIcon
                          name={copiedSender ? "check" : "copy"}
                          size={12}
                          color={copiedSender ? palette.ok : palette.muted}
                        />
                        <Text
                          style={[
                            styles.copyChipText,
                            { color: copiedSender ? palette.ok : palette.muted },
                          ]}
                        >
                          {copiedSender ? "已复制" : "复制"}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              </View>

              <Pressable
                accessibilityRole="button"
                onPress={() => setShowDetails((v) => !v)}
                style={[styles.detailsToggle, { borderTopColor: palette.layoutBorder }]}
              >
                <Text style={[styles.detailsToggleText, { color: palette.accentInk }]}>
                  {showDetails ? "收起邮件详情" : "查看发件人 / 收件人 / 时间详情"}
                </Text>
                <AppIcon
                  name={showDetails ? "chevron-up" : "chevron-down"}
                  size={15}
                  color={palette.accentInk}
                />
              </Pressable>

              {showDetails ? (
                <View
                  style={[
                    styles.detailsBox,
                    { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
                  ]}
                >
                  <Text style={[styles.detailKey, { color: palette.muted }]}>发件人 (From)</Text>
                  <Text selectable style={[styles.detailVal, { color: palette.ink }]}>
                    {message.from}
                  </Text>

                  <Text style={[styles.detailKey, { color: palette.muted }]}>收件人 (To)</Text>
                  <Text selectable style={[styles.detailVal, { color: palette.ink }]}>
                    {message.to?.length ? message.to.join("、") : "—"}
                  </Text>

                  <Text style={[styles.detailKey, { color: palette.muted }]}>接收时间</Text>
                  <Text style={[styles.detailVal, { color: palette.ink }]}>
                    {formatFullTime(message.receivedAt)}
                  </Text>

                  <Text style={[styles.detailKey, { color: palette.muted }]}>标签 (Labels)</Text>
                  <Text style={[styles.detailVal, { color: palette.ink }]}>
                    {visibleLabels.length ? visibleLabels.join("、") : "—"}
                  </Text>
                </View>
              ) : null}
            </View>

            {/* Calendar Invite Card */}
            {message.calendar ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.infoBg, borderColor: palette.infoBorder },
                ]}
              >
                <View style={styles.calHead}>
                  <View style={[styles.calIconWrap, { backgroundColor: palette.card }]}>
                    <AppIcon name="calendar" size={18} color={palette.info} />
                  </View>
                  <View style={styles.flex}>
                    <Text style={[styles.calTitle, { color: palette.ink }]}>
                      日历邀请 · {message.calendar.summary || "（无标题）"}
                    </Text>
                    <Text style={[styles.calMeta, { color: palette.muted }]}>
                      开始：{message.calendar.start || "时间未知"}
                    </Text>
                    {message.calendar.end ? (
                      <Text style={[styles.calMeta, { color: palette.muted }]}>
                        结束：{message.calendar.end}
                      </Text>
                    ) : null}
                    <Text style={[styles.calMeta, { color: palette.muted }]}>
                      组织者：{message.calendar.organizer || "未知"}
                    </Text>
                  </View>
                </View>

                <View style={styles.calBtnRow}>
                  {(
                    [
                      { key: "accept", label: "接受", primary: true },
                      { key: "tentative", label: "暂定", primary: false },
                      { key: "decline", label: "拒绝", primary: false },
                    ] as const
                  ).map((btn) => (
                    <Pressable
                      key={btn.key}
                      accessibilityRole="button"
                      disabled={Boolean(calendarSubmitting)}
                      onPress={() => void handleCalendarReply(btn.key)}
                      style={[
                        styles.calBtn,
                        {
                          backgroundColor: btn.primary ? palette.accent : palette.card,
                          borderColor: btn.primary ? palette.accent : palette.infoBorder,
                        },
                      ]}
                    >
                      {calendarSubmitting === btn.key ? (
                        <ActivityIndicator
                          size="small"
                          color={btn.primary ? palette.accentPrimaryFg : palette.info}
                        />
                      ) : (
                        <Text
                          style={[
                            styles.calBtnText,
                            { color: btn.primary ? palette.accentPrimaryFg : palette.ink },
                          ]}
                        >
                          {btn.label}
                        </Text>
                      )}
                    </Pressable>
                  ))}
                </View>
                <Text style={[styles.calHint, { color: palette.muted }]}>
                  点击回复仅生成待确认草稿，需在发信闸门确认后才会发送。
                </Text>
              </View>
            ) : null}

            {/* Body Section */}
            <View
              style={[
                styles.bodyCard,
                { backgroundColor: palette.card, borderColor: palette.layoutBorder },
              ]}
            >
              <View style={[styles.modeBar, { borderBottomColor: palette.layoutBorder }]}>
                <View style={styles.trustPill}>
                  <AppIcon name="shield" size={13} color={palette.accent} />
                  <Text numberOfLines={1} style={[styles.trustText, { color: palette.muted }]}>
                    {showHtml ? "沙盒无 JS 渲染 · 已拦截外链跟踪" : "纯文本模式 · 可折叠引用"}
                  </Text>
                </View>

                {canToggleMode ? (
                  <View
                    style={[
                      styles.modeSwitch,
                      { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
                    ]}
                  >
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setViewMode("html")}
                      style={[
                        styles.modeBtn,
                        viewMode === "html" && { backgroundColor: palette.card },
                      ]}
                    >
                      <Text
                        style={[
                          styles.modeBtnText,
                          { color: viewMode === "html" ? palette.accentInk : palette.muted },
                        ]}
                      >
                        富文本
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setViewMode("text")}
                      style={[
                        styles.modeBtn,
                        viewMode === "text" && { backgroundColor: palette.card },
                      ]}
                    >
                      <Text
                        style={[
                          styles.modeBtnText,
                          { color: viewMode === "text" ? palette.accentInk : palette.muted },
                        ]}
                      >
                        纯文本
                      </Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>

              {showHtml ? (
                <View>
                  <View style={{ height: webViewHeight }}>
                    <WebView
                      originWhitelist={["about:blank"]}
                      source={{ html: sandboxedHtml }}
                      javaScriptEnabled={false}
                      domStorageEnabled={false}
                      allowFileAccess={false}
                      allowUniversalAccessFromFileURLs={false}
                      setSupportMultipleWindows={false}
                      mixedContentMode="never"
                      nestedScrollEnabled
                      onShouldStartLoadWithRequest={(req) => {
                        if (req.url === "about:blank" && req.navigationType !== "click") {
                          return true;
                        }
                        if (isAllowedExternalUrl(req.url)) {
                          handleOpenExternalUrl(req.url);
                        } else {
                          showToast("已拦截不安全外链", true);
                        }
                        return false;
                      }}
                      style={{ backgroundColor: "transparent", flex: 1 }}
                    />
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setWebExpanded((v) => !v)}
                    style={[styles.expandWebBtn, { borderTopColor: palette.layoutBorder }]}
                  >
                    <Text style={[styles.expandWebText, { color: palette.accentInk }]}>
                      {webExpanded ? "收起视窗高度" : "扩展正文阅读高度"}
                    </Text>
                  </Pressable>
                </View>
              ) : plainBlocks.length > 0 ? (
                <View style={styles.plainWrap}>
                  {plainBlocks.map((block, idx) => renderPlainBlock(block, idx))}
                </View>
              ) : (
                <Text style={[styles.emptyBody, { color: palette.muted }]}>
                  这封邮件没有可显示的正文内容。
                </Text>
              )}
            </View>

            {/* Attachments Section */}
            {message.attachments?.length ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.card, borderColor: palette.layoutBorder },
                ]}
              >
                <View style={styles.sectionHead}>
                  <AppIcon name="paperclip" size={16} color={palette.ink} />
                  <Text style={[styles.sectionTitle, { color: palette.ink }]}>
                    附件（{message.attachments.length}）
                  </Text>
                </View>

                <View style={styles.attList}>
                  {message.attachments.map((att, idx) => {
                    const ext = fileExtensionBadge(att.name);
                    const toneStyle = extToneStyles(ext.tone);
                    const dlCheck = canDownloadAttachment(att);
                    const scanStatus = att.scan?.status;
                    const attIndex = att.index ?? idx;
                    const isDownloading = downloadingIndex === attIndex;

                    const scanBadge =
                      scanStatus === "clean"
                        ? { label: "未发现威胁", bg: palette.okBg, fg: palette.ok }
                        : scanStatus === "infected"
                          ? {
                              label: att.scan?.signature
                                ? `扫描发现威胁（${att.scan.signature}）`
                                : "扫描发现威胁",
                              bg: palette.dangerBg,
                              fg: palette.danger,
                            }
                          : scanStatus
                            ? { label: "扫描不可用", bg: palette.surfaceMuted, fg: palette.muted }
                            : null;

                    return (
                      <View
                        key={`${attIndex}-${att.name}`}
                        style={[
                          styles.attCard,
                          {
                            backgroundColor: palette.surfaceSubtle,
                            borderColor:
                              scanStatus === "infected"
                                ? palette.dangerBorder
                                : palette.layoutBorder,
                          },
                        ]}
                      >
                        <View style={[styles.extBadge, { backgroundColor: toneStyle.bg }]}>
                          <Text style={[styles.extText, { color: toneStyle.fg }]}>{ext.label}</Text>
                        </View>

                        <View style={styles.attMeta}>
                          <Text numberOfLines={1} style={[styles.attName, { color: palette.ink }]}>
                            {att.name}
                          </Text>
                          <View style={styles.attSubRow}>
                            <Text style={[styles.attSize, { color: palette.muted }]}>
                              {formatBytes(att.size)}
                            </Text>
                            {scanBadge ? (
                              <View style={[styles.scanPill, { backgroundColor: scanBadge.bg }]}>
                                <Text style={[styles.scanText, { color: scanBadge.fg }]}>
                                  {scanBadge.label}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          {!dlCheck.allowed ? (
                            <Text style={[styles.attBlockedText, { color: palette.danger }]}>
                              {dlCheck.reason}
                            </Text>
                          ) : null}
                        </View>

                        {dlCheck.allowed ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`下载 ${att.name}`}
                            disabled={isDownloading}
                            onPress={() => void handleDownloadAttachment(att, idx)}
                            style={[
                              styles.dlBtn,
                              {
                                backgroundColor: palette.btnSecondaryBg,
                                borderColor: palette.btnSecondaryBorder,
                              },
                            ]}
                          >
                            {isDownloading ? (
                              <ActivityIndicator size="small" color={palette.btnSecondaryFg} />
                            ) : (
                              <>
                                <AppIcon name="download" size={14} color={palette.btnSecondaryFg} />
                                <Text style={[styles.dlText, { color: palette.btnSecondaryFg }]}>
                                  下载
                                </Text>
                              </>
                            )}
                          </Pressable>
                        ) : (
                          <View
                            style={[
                              styles.dlDisabled,
                              { backgroundColor: palette.disabledBg },
                            ]}
                          >
                            <AppIcon name="lock" size={14} color={palette.disabledFg} />
                          </View>
                        )}
                      </View>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {/* Same-Thread Drawer */}
            {thread.length > 1 ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.card, borderColor: palette.layoutBorder },
                ]}
              >
                <View style={styles.sectionHead}>
                  <AppIcon name="mail" size={16} color={palette.ink} />
                  <Text style={[styles.sectionTitle, { color: palette.ink }]}>
                    同一会话 · {thread.length} 封
                  </Text>
                </View>

                <View style={styles.threadList}>
                  {thread.map((item) => {
                    const isCurrent = item.id === message.id;
                    const itemSender = parseSender(item.from);
                    return (
                      <Pressable
                        key={`${item.mailboxId}-${item.id}`}
                        accessibilityRole="button"
                        disabled={isCurrent}
                        onPress={() =>
                          router.push({
                            pathname: "/mail/[id]",
                            params: { id: item.id, mailboxId: item.mailboxId },
                          })
                        }
                        style={[
                          styles.threadItem,
                          {
                            backgroundColor: isCurrent
                              ? palette.accentSelected
                              : palette.surfaceSubtle,
                            borderColor: isCurrent ? palette.accentBorder : palette.layoutBorder,
                          },
                        ]}
                      >
                        <View style={styles.threadTop}>
                          <Text numberOfLines={1} style={[styles.threadSender, { color: palette.ink }]}>
                            {itemSender.name || item.from}
                          </Text>
                          {isCurrent ? (
                            <View style={[styles.currentPill, { backgroundColor: palette.accent }]}>
                              <Text style={[styles.currentText, { color: palette.accentPrimaryFg }]}>
                                当前查看
                              </Text>
                            </View>
                          ) : null}
                          <Text style={[styles.threadTime, { color: palette.muted }]}>
                            {formatSmartTime(item.receivedAt)}
                          </Text>
                        </View>
                        <Text numberOfLines={1} style={[styles.threadSubj, { color: palette.muted }]}>
                          {item.subject || "（无主题）"}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </ScrollView>

          {/* Sticky Bottom Action Bar */}
          <View
            style={[
              styles.bottomBar,
              {
                backgroundColor: palette.card,
                borderTopColor: palette.layoutBorder,
                paddingBottom: Math.max(12, insets.bottom + 6),
              },
            ]}
          >
            <Pressable
              accessibilityRole="button"
              onPress={handleReply}
              style={[
                styles.bottomPrimaryBtn,
                { backgroundColor: palette.accent },
              ]}
            >
              <AppIcon name="reply" size={16} color={palette.accentPrimaryFg} />
              <Text style={[styles.bottomPrimaryText, { color: palette.accentPrimaryFg }]}>
                回复草稿
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={handleForward}
              style={[
                styles.bottomSecondaryBtn,
                {
                  backgroundColor: palette.btnSecondaryBg,
                  borderColor: palette.btnSecondaryBorder,
                },
              ]}
            >
              <AppIcon name="forward" size={16} color={palette.btnSecondaryFg} />
              <Text style={[styles.bottomSecondaryText, { color: palette.btnSecondaryFg }]}>
                转发
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={Boolean(organizingAction)}
              onPress={() => void handleOrganize("archive")}
              style={[
                styles.bottomSecondaryBtn,
                {
                  backgroundColor: palette.btnSecondaryBg,
                  borderColor: palette.btnSecondaryBorder,
                },
              ]}
            >
              <AppIcon name="archive" size={16} color={palette.btnSecondaryFg} />
              <Text style={[styles.bottomSecondaryText, { color: palette.btnSecondaryFg }]}>
                归档
              </Text>
            </Pressable>
          </View>
        </>
      )}

      {/* More Sheet: Move to Junk / Move to Folder */}
      <Modal
        visible={moreSheetOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setMoreSheetOpen(false)}
      >
        <View style={[styles.modalOverlay, { backgroundColor: palette.overlay }]}>
          <Pressable style={styles.flex} onPress={() => setMoreSheetOpen(false)} />
          <View
            style={[
              styles.moreSheet,
              {
                backgroundColor: palette.card,
                borderColor: palette.layoutBorder,
                paddingBottom: Math.max(20, insets.bottom + 10),
              },
            ]}
          >
            <View style={styles.sheetHandleWrap}>
              <View style={[styles.sheetHandle, { backgroundColor: palette.uiBorder }]} />
            </View>
            <Text style={[styles.moreTitle, { color: palette.ink }]}>整理邮件</Text>

            <Pressable
              accessibilityRole="button"
              disabled={Boolean(organizingAction)}
              onPress={() => void handleOrganize("junk")}
              style={[
                styles.moreDangerRow,
                {
                  backgroundColor: palette.btnDangerBg,
                  borderColor: palette.btnDangerBorder,
                },
              ]}
            >
              <AppIcon name="trash" size={17} color={palette.btnDangerFg} />
              <Text style={[styles.moreDangerText, { color: palette.btnDangerFg }]}>
                移入垃圾箱
              </Text>
            </Pressable>

            <Text style={[styles.moreSubLabel, { color: palette.muted }]}>移动到文件夹</Text>
            {moveFolders.length === 0 ? (
              <Text style={[styles.emptyMoveText, { color: palette.muted }]}>
                当前连接没有其他可移动的文件夹
              </Text>
            ) : (
              <ScrollView style={styles.moveList} contentContainerStyle={{ gap: 8 }}>
                {moveFolders.map((folder) => (
                  <Pressable
                    key={folder.id}
                    accessibilityRole="button"
                    disabled={Boolean(organizingAction)}
                    onPress={() => void handleOrganize("move", folder.id)}
                    style={[
                      styles.moveRow,
                      {
                        backgroundColor: palette.surfaceSubtle,
                        borderColor: palette.layoutBorder,
                      },
                    ]}
                  >
                    <AppIcon name="folder" size={16} color={palette.accent} />
                    <Text style={[styles.moveRowText, { color: palette.ink }]}>
                      {resolveFolderLabel(folder)}
                    </Text>
                  </Pressable>
                ))}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>

      {toast ? (
        <View
          style={[
            styles.toast,
            {
              bottom: Math.max(82, insets.bottom + 72),
              backgroundColor: toast.isError ? palette.danger : palette.ink,
            },
          ]}
        >
          <Text style={styles.toastText}>{toast.text}</Text>
        </View>
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  topBar: {
    minHeight: 52,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  backBtn: {
    minHeight: 40,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingRight: 8,
  },
  backText: { fontSize: 15, fontWeight: "700" },
  topTools: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  toolBtn: {
    minHeight: 36,
    minWidth: 36,
    borderRadius: RADIUS.sm,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  toolText: { fontSize: 12, fontWeight: "700" },
  centerBox: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 28,
    gap: 10,
  },
  centerTitle: { fontSize: 17, fontWeight: "700" },
  centerSub: { fontSize: 13, textAlign: "center", lineHeight: 19 },
  retryBtn: {
    minHeight: 42,
    paddingHorizontal: 22,
    borderRadius: RADIUS.md,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 6,
  },
  retryText: { fontSize: 14, fontWeight: "700" },
  scrollContent: {
    padding: 14,
    paddingBottom: 28,
    gap: 12,
  },
  card: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  subjectTitle: {
    fontSize: 19,
    fontWeight: "800",
    lineHeight: 26,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  labelChip: {
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  labelChipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  senderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginTop: 2,
  },
  avatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: {
    fontSize: 16,
    fontWeight: "800",
  },
  senderInfo: {
    flex: 1,
    gap: 3,
  },
  senderLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  senderName: {
    flex: 1,
    fontSize: 15,
    fontWeight: "700",
  },
  timeText: {
    fontSize: 12,
    fontFamily: MONO_FONT,
  },
  addrCopyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  senderAddr: {
    flex: 1,
    fontSize: 12,
    fontFamily: MONO_FONT,
  },
  copyChip: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 8,
    paddingVertical: 3,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  copyChipText: {
    fontSize: 11,
    fontWeight: "700",
  },
  detailsToggle: {
    borderTopWidth: 1,
    paddingTop: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  detailsToggleText: {
    fontSize: 12,
    fontWeight: "700",
  },
  detailsBox: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 10,
    gap: 4,
  },
  detailKey: {
    fontSize: 11,
    fontWeight: "700",
    marginTop: 4,
  },
  detailVal: {
    fontSize: 12,
    lineHeight: 17,
  },
  calHead: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  calIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  calTitle: {
    fontSize: 15,
    fontWeight: "800",
  },
  calMeta: {
    fontSize: 12,
    marginTop: 2,
  },
  calBtnRow: {
    flexDirection: "row",
    gap: 8,
  },
  calBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  calBtnText: {
    fontSize: 13,
    fontWeight: "700",
  },
  calHint: {
    fontSize: 11,
    lineHeight: 16,
  },
  bodyCard: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    overflow: "hidden",
  },
  modeBar: {
    borderBottomWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  trustPill: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  trustText: {
    flex: 1,
    fontSize: 11,
    fontWeight: "600",
  },
  modeSwitch: {
    flexDirection: "row",
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  modeBtn: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  modeBtnText: {
    fontSize: 11,
    fontWeight: "700",
  },
  expandWebBtn: {
    borderTopWidth: 1,
    paddingVertical: 10,
    alignItems: "center",
  },
  expandWebText: {
    fontSize: 12,
    fontWeight: "700",
  },
  plainWrap: {
    padding: 14,
    gap: 10,
  },
  bodyPara: {
    gap: 2,
  },
  plainLine: {
    fontSize: 15,
    lineHeight: 23,
  },
  plainLink: {
    textDecorationLine: "underline",
  },
  quoteBox: {
    borderLeftWidth: 3,
    borderRadius: RADIUS.sm,
    padding: 10,
    gap: 8,
  },
  quoteToggle: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  quoteToggleText: {
    fontSize: 12,
    fontWeight: "700",
  },
  quoteBody: {
    gap: 2,
  },
  signatureBox: {
    borderTopWidth: 1,
    paddingTop: 10,
    gap: 2,
  },
  signatureLine: {
    fontSize: 13,
    lineHeight: 19,
  },
  emptyBody: {
    padding: 18,
    fontSize: 13,
    textAlign: "center",
  },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: "800",
  },
  attList: {
    gap: 8,
  },
  attCard: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  extBadge: {
    width: 42,
    height: 42,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  extText: {
    fontSize: 11,
    fontWeight: "800",
    fontFamily: MONO_FONT,
  },
  attMeta: {
    flex: 1,
    gap: 4,
  },
  attName: {
    fontSize: 13,
    fontWeight: "700",
  },
  attSubRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  attSize: {
    fontSize: 11,
    fontFamily: MONO_FONT,
  },
  scanPill: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 7,
    paddingVertical: 1,
  },
  scanText: {
    fontSize: 10,
    fontWeight: "700",
  },
  attBlockedText: {
    fontSize: 11,
    fontWeight: "700",
  },
  dlBtn: {
    minHeight: 36,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  dlText: {
    fontSize: 12,
    fontWeight: "700",
  },
  dlDisabled: {
    width: 36,
    height: 36,
    borderRadius: RADIUS.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  threadList: {
    gap: 8,
  },
  threadItem: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 11,
    gap: 4,
  },
  threadTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  threadSender: {
    flex: 1,
    fontSize: 13,
    fontWeight: "700",
  },
  currentPill: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 7,
    paddingVertical: 1,
  },
  currentText: {
    fontSize: 10,
    fontWeight: "700",
  },
  threadTime: {
    fontSize: 11,
    fontFamily: MONO_FONT,
  },
  threadSubj: {
    fontSize: 12,
  },
  bottomBar: {
    borderTopWidth: 1,
    paddingHorizontal: 14,
    paddingTop: 10,
    flexDirection: "row",
    gap: 8,
  },
  bottomPrimaryBtn: {
    flex: 1.4,
    minHeight: 44,
    borderRadius: RADIUS.md,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  bottomPrimaryText: {
    fontSize: 14,
    fontWeight: "800",
  },
  bottomSecondaryBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  bottomSecondaryText: {
    fontSize: 13,
    fontWeight: "700",
  },
  modalOverlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  moreSheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: 1,
    paddingHorizontal: 16,
    paddingTop: 8,
    maxHeight: "70%",
    gap: 10,
  },
  sheetHandleWrap: {
    alignItems: "center",
    paddingVertical: 6,
  },
  sheetHandle: {
    width: 38,
    height: 4,
    borderRadius: 2,
  },
  moreTitle: {
    fontSize: 17,
    fontWeight: "800",
  },
  moreDangerRow: {
    minHeight: 46,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  moreDangerText: {
    fontSize: 14,
    fontWeight: "700",
  },
  moreSubLabel: {
    fontSize: 12,
    fontWeight: "700",
    marginTop: 4,
  },
  moveList: {
    maxHeight: 240,
  },
  moveRow: {
    minHeight: 44,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  moveRowText: {
    fontSize: 14,
    fontWeight: "600",
  },
  emptyMoveText: {
    fontSize: 13,
    paddingVertical: 8,
  },
  toast: {
    position: "absolute",
    alignSelf: "center",
    borderRadius: RADIUS.pill,
    paddingHorizontal: 16,
    paddingVertical: 9,
    shadowColor: "#000000",
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  toastText: {
    color: "#ffffff",
    fontSize: 13,
    fontWeight: "700",
  },
});
