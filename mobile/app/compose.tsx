import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { useQuery } from "@tanstack/react-query";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system";
import { useRouter } from "expo-router";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import type { MailboxId } from "@contract/index";
import { mobileApi, type MailboxItem } from "@/api/client";
import { AppIcon } from "@/components/AppIcon";
import {
  canDownloadAttachment,
  createIdempotencyKey,
  formatBytes,
  parseAddressList,
  protocolLabel,
  validateDraftAttachments,
} from "@/mail/mail-utils";
import { useActiveInstance, useAppStore } from "@/state/app-store";
import { queryClient } from "@/state/query-client";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

interface DraftAttachmentFile {
  name: string;
  contentType: string;
  size: number;
  contentBase64: string;
}

export default function ComposeScreen() {
  const palette = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const activeInstance = useActiveInstance();
  const selectedMailboxId = useAppStore((s) => s.selectedMailboxId);
  const consumeComposeHandoff = useAppStore((s) => s.consumeComposeHandoff);

  // Stable screen-level UUID so weak-network retries never duplicate drafts.
  const idempotencyKeyRef = useRef<string>(createIdempotencyKey());
  const handoffAppliedRef = useRef(false);

  const [mailboxId, setMailboxId] = useState<string>(selectedMailboxId ?? "");
  const [replyToMessageId, setReplyToMessageId] = useState<string | undefined>(undefined);
  const [replyToMailboxId, setReplyToMailboxId] = useState<string | undefined>(undefined);
  const [toList, setToList] = useState<string[]>([]);
  const [toInput, setToInput] = useState("");
  const [ccList, setCcList] = useState<string[]>([]);
  const [ccInput, setCcInput] = useState("");
  const [bccList, setBccList] = useState<string[]>([]);
  const [bccInput, setBccInput] = useState("");
  const [showCcBcc, setShowCcBcc] = useState(false);
  const [subject, setSubject] = useState("");
  const [text, setText] = useState("");
  const [files, setFiles] = useState<DraftAttachmentFile[]>([]);
  const [loadingForwardAtts, setLoadingForwardAtts] = useState(false);
  const [pickingFiles, setPickingFiles] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [includeSignature, setIncludeSignature] = useState(true);
  const [error, setError] = useState("");
  const [warningNotice, setWarningNotice] = useState("");

  const mailboxesQuery = useQuery({
    queryKey: ["mailboxes", activeInstance?.id ?? "none"],
    enabled: Boolean(activeInstance),
    queryFn: async () => {
      if (!activeInstance) return [];
      return mobileApi.listMailboxes(activeInstance.id);
    },
  });

  const mailboxes = mailboxesQuery.data ?? [];

  // Dedupe to connection inbox (one sender entry per connected email account)
  const senderInboxes = useMemo<MailboxItem[]>(() => {
    const seen = new Set<string>();
    const rows: MailboxItem[] = [];
    for (const box of mailboxes) {
      const key = box.connectionId || box.address || box.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const inbox =
        mailboxes.find(
          (item) => (item.connectionId || item.address || item.id) === key && item.folderRole === "inbox",
        ) ?? box;
      rows.push(inbox);
    }
    return rows;
  }, [mailboxes]);

  const resolveSenderInboxId = (targetId: string): string => {
    const folder = mailboxes.find((b) => b.id === targetId);
    if (!folder) return senderInboxes[0]?.id ?? "";
    const key = folder.connectionId || folder.address || folder.id;
    return (
      senderInboxes.find((b) => (b.connectionId || b.address || b.id) === key)?.id ??
      senderInboxes[0]?.id ??
      ""
    );
  };

  // Apply reply/forward in-memory handoff once on mount
  useEffect(() => {
    if (handoffAppliedRef.current) return;
    handoffAppliedRef.current = true;
    const handoff = consumeComposeHandoff();
    if (!handoff) return;

    setMailboxId(handoff.mailboxId);
    setSubject(handoff.subject);

    if (handoff.mode === "reply") {
      if (handoff.replyToMessageId) {
        setReplyToMessageId(handoff.replyToMessageId);
        setReplyToMailboxId(handoff.mailboxId);
      }
      if (handoff.to?.length) setToList(handoff.to);
      setText(`\n\n----- 原邮件 -----\n${handoff.quoteText}`);
      return;
    }

    // Forward mode
    setText(`\n\n----- 转发原文 -----\n${handoff.quoteText}`);
    const forwardAtts = handoff.attachments ?? [];
    if (forwardAtts.length > 0 && activeInstance && handoff.sourceMessageId) {
      const skipped: string[] = [];
      const eligible = forwardAtts.filter((att) => {
        const check = canDownloadAttachment(att);
        if (!check.allowed || att.index === undefined) {
          skipped.push(`「${att.name}」(${check.reason ?? "不可用"})`);
          return false;
        }
        return true;
      });
      if (skipped.length > 0) {
        setWarningNotice(`已自动跳过不可转发的附件：${skipped.join("、")}`);
      }
      const limitCheck = validateDraftAttachments(
        eligible.map((a) => ({ name: a.name, size: a.size })),
      );
      if (!limitCheck.ok) {
        setError(limitCheck.message);
      } else if (eligible.length > 0) {
        setLoadingForwardAtts(true);
        void (async () => {
          const loaded: DraftAttachmentFile[] = [];
          try {
            for (const att of eligible) {
              if (att.index === undefined) continue;
              const dl = await mobileApi.downloadAttachmentBase64(activeInstance.id, {
                messageId: handoff.sourceMessageId!,
                mailboxId: handoff.mailboxId,
                index: att.index,
                fileName: att.name,
              });
              loaded.push({
                name: att.name,
                contentType: att.contentType || dl.mimeType,
                size: att.size,
                contentBase64: dl.contentBase64,
              });
            }
            setFiles(loaded);
          } catch (err) {
            setError(err instanceof Error ? err.message : "加载转发附件失败");
          } finally {
            setLoadingForwardAtts(false);
          }
        })();
      }
    }
  }, [activeInstance, consumeComposeHandoff]);

  // Snap selected mailboxId to its connection's inbox once mailboxes load
  useEffect(() => {
    if (senderInboxes.length === 0) return;
    if (!mailboxId) {
      const fallback = selectedMailboxId
        ? resolveSenderInboxId(selectedMailboxId)
        : senderInboxes[0].id;
      setMailboxId(fallback);
      return;
    }
    const alreadySender = senderInboxes.some((s) => s.id === mailboxId);
    if (!alreadySender) {
      const resolved = resolveSenderInboxId(mailboxId);
      if (resolved) setMailboxId(resolved);
    }
  }, [senderInboxes, mailboxes]);

  const activeSender = useMemo(
    () => senderInboxes.find((s) => s.id === mailboxId) ?? senderInboxes[0] ?? null,
    [senderInboxes, mailboxId],
  );

  useEffect(() => {
    setIncludeSignature(activeSender?.signatureEnabled !== false);
  }, [activeSender?.id, activeSender?.signatureEnabled]);

  const commitRecipientField = (
    raw: string,
    current: string[],
    setList: React.Dispatch<React.SetStateAction<string[]>>,
    setInput: React.Dispatch<React.SetStateAction<string>>,
  ) => {
    const parsed = parseAddressList(raw);
    if (parsed.length === 0) return;
    setList((prev) => [...new Set([...prev, ...parsed])]);
    setInput("");
  };

  const handleRecipientChange = (
    val: string,
    current: string[],
    setList: React.Dispatch<React.SetStateAction<string[]>>,
    setInput: React.Dispatch<React.SetStateAction<string>>,
  ) => {
    if (/[;,，；\s]$/.test(val)) {
      commitRecipientField(val, current, setList, setInput);
    } else {
      setInput(val);
    }
  };

  const totalAttachmentBytes = useMemo(
    () => files.reduce((sum, f) => sum + f.size, 0),
    [files],
  );

  const handlePickDocuments = async () => {
    if (pickingFiles || submitting) return;
    setError("");
    setPickingFiles(true);
    try {
      const res = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (res.canceled || !res.assets?.length) return;

      const added: DraftAttachmentFile[] = [];
      try {
        for (const asset of res.assets) {
          try {
            let size = typeof asset.size === "number" ? asset.size : 0;
            if (!size) {
              const info = await FileSystem.getInfoAsync(asset.uri, { size: true });
              if (info.exists && typeof info.size === "number") {
                size = info.size;
              }
            }
            const check = validateDraftAttachments([
              ...files.map((f) => ({ name: f.name, size: f.size })),
              ...added.map((f) => ({ name: f.name, size: f.size })),
              { name: asset.name, size },
            ]);
            if (!check.ok) {
              setError(check.message);
              break;
            }
            const contentBase64 = await FileSystem.readAsStringAsync(asset.uri, {
              encoding: FileSystem.EncodingType.Base64,
            });
            if (!contentBase64) {
              setError(`附件「${asset.name}」内容为空，未添加`);
              continue;
            }
            added.push({
              name: asset.name,
              contentType: asset.mimeType || "application/octet-stream",
              size,
              contentBase64,
            });
          } finally {
            await FileSystem.deleteAsync(asset.uri, { idempotent: true }).catch(() => undefined);
          }
        }
      } finally {
        await Promise.allSettled(
          res.assets.map((asset) => FileSystem.deleteAsync(asset.uri, { idempotent: true })),
        );
      }
      if (added.length > 0) {
        setFiles((prev) => [...prev, ...added]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "选择附件失败");
    } finally {
      setPickingFiles(false);
    }
  };

  const handleSubmitDraft = async () => {
    if (!activeInstance || submitting || loadingForwardAtts) return;
    setError("");

    const finalTo = [...new Set([...toList, ...parseAddressList(toInput)])];
    const finalCc = [...new Set([...ccList, ...parseAddressList(ccInput)])];
    const finalBcc = [...new Set([...bccList, ...parseAddressList(bccInput)])];

    if (!activeSender) {
      setError("请先在「管理邮箱连接」绑定至少一个邮箱");
      return;
    }
    if (finalTo.length === 0) {
      setError("请填写至少一位收件人");
      return;
    }
    if (!subject.trim()) {
      setError("请填写邮件主题");
      return;
    }
    if (!text.trim()) {
      setError("请填写邮件正文");
      return;
    }
    const attCheck = validateDraftAttachments(files.map((f) => ({ name: f.name, size: f.size })));
    if (!attCheck.ok) {
      setError(attCheck.message);
      return;
    }

    setSubmitting(true);
    try {
      const replyFolder = replyToMailboxId ? mailboxes.find((b) => b.id === replyToMailboxId) : undefined;
      const replyConnKey = replyFolder ? (replyFolder.connectionId || replyFolder.address || replyFolder.id) : "";
      const activeConnKey = activeSender.connectionId || activeSender.address || activeSender.id;
      const keepReply = Boolean(
        replyToMessageId &&
          (!replyToMailboxId ||
            replyToMailboxId === activeSender.id ||
            (replyConnKey && replyConnKey === activeConnKey)),
      );
      const prepared = await mobileApi.createDraft(activeInstance.id, {
        mailboxId: activeSender.id,
        to: finalTo,
        ...(finalCc.length ? { cc: finalCc } : {}),
        ...(finalBcc.length ? { bcc: finalBcc } : {}),
        subject: subject.trim(),
        text,
        includeSignature,
        ...(keepReply
          ? {
              replyToMessageId,
              ...(replyToMailboxId ? { replyToMailboxId } : {}),
            }
          : {}),
        ...(files.length
          ? {
              attachments: files.map((f) => ({
                name: f.name,
                contentType: f.contentType,
                contentBase64: f.contentBase64,
              })),
            }
          : {}),
        idempotency_key: idempotencyKeyRef.current,
      });
      void queryClient.invalidateQueries({ queryKey: ["gate-queue"] });
      router.replace({
        pathname: "/gate/[draftId]",
        params: { draftId: prepared.draftId },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "生成待确认草稿失败");
    } finally {
      setSubmitting(false);
    }
  };

  const renderChipSection = (
    label: string,
    chips: string[],
    setChips: React.Dispatch<React.SetStateAction<string[]>>,
    inputVal: string,
    setInputVal: React.Dispatch<React.SetStateAction<string>>,
    placeholder: string,
  ) => (
    <View style={[styles.fieldCard, { backgroundColor: palette.card, borderColor: palette.layoutBorder }]}>
      <Text style={[styles.fieldLabel, { color: palette.muted }]}>{label}</Text>
      {chips.length > 0 ? (
        <View style={styles.chipWrap}>
          {chips.map((addr, idx) => (
            <View
              key={`${addr}-${idx}`}
              style={[
                styles.addrChip,
                { backgroundColor: palette.accentSelected, borderColor: palette.accentBorder },
              ]}
            >
              <Text style={[styles.addrChipText, { color: palette.accentInk }]}>{addr}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`移除 ${addr}`}
                hitSlop={4}
                onPress={() => setChips((prev) => prev.filter((_, i) => i !== idx))}
              >
                <AppIcon name="close" size={13} color={palette.accentInk} />
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}
      <View style={styles.addrInputRow}>
        <TextInput
          value={inputVal}
          onChangeText={(v) => handleRecipientChange(v, chips, setChips, setInputVal)}
          onBlur={() => commitRecipientField(inputVal, chips, setChips, setInputVal)}
          onSubmitEditing={() => commitRecipientField(inputVal, chips, setChips, setInputVal)}
          placeholder={placeholder}
          placeholderTextColor={palette.disabledFg}
          autoCapitalize="none"
          keyboardType="email-address"
          returnKeyType="done"
          style={[styles.singleInput, { color: palette.ink }]}
        />
        {inputVal.trim() ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => commitRecipientField(inputVal, chips, setChips, setInputVal)}
            style={[styles.addAddrBtn, { backgroundColor: palette.surfaceSubtle }]}
          >
            <Text style={[styles.addAddrText, { color: palette.accentInk }]}>添加</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]} edges={["top"]}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        {/* Top Bar */}
        <View
          style={[
            styles.topBar,
            { backgroundColor: palette.card, borderBottomColor: palette.layoutBorder },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="取消写信"
            onPress={() => router.back()}
            style={styles.closeBtn}
          >
            <AppIcon name="close" size={20} color={palette.ink} />
          </Pressable>
          <Text style={[styles.topTitle, { color: palette.ink }]}>撰写草稿</Text>
          <View style={styles.topRightPlaceholder} />
        </View>

        <ScrollView
          contentContainerStyle={styles.scrollBody}
          keyboardShouldPersistTaps="handled"
        >
          {/* Gate Reminder */}
          <View
            style={[
              styles.gateNotice,
              { backgroundColor: palette.surfaceTint, borderColor: palette.accentBorder },
            ]}
          >
            <AppIcon name="shield" size={16} color={palette.accent} />
            <Text style={[styles.gateNoticeText, { color: palette.accentInk }]}>
              生成后不会直接发出，将跳转至 30 分钟确认闸门，人工滑块确认后才会投递。
            </Text>
          </View>

          {/* Sender Connection Picker */}
          <View
            style={[
              styles.fieldCard,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <Text style={[styles.fieldLabel, { color: palette.muted }]}>发件邮箱</Text>
            {mailboxesQuery.isLoading ? (
              <ActivityIndicator color={palette.accent} style={{ alignSelf: "flex-start" }} />
            ) : activeSender ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setPickerOpen(true)}
                style={[
                  styles.senderPicker,
                  { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
                ]}
              >
                <View style={styles.flex}>
                  <Text numberOfLines={1} style={[styles.senderAddrText, { color: palette.ink }]}>
                    {activeSender.address}
                  </Text>
                  <Text style={[styles.senderProtoText, { color: palette.muted }]}>
                    {protocolLabel(activeSender.provider)}
                  </Text>
                </View>
                <AppIcon name="chevron-down" size={17} color={palette.muted} />
              </Pressable>
            ) : (
              <Pressable
                accessibilityRole="button"
                onPress={() => router.push("/mailboxes")}
                style={[
                  styles.senderPicker,
                  { backgroundColor: palette.warnBg, borderColor: palette.warnBorder },
                ]}
              >
                <Text style={[styles.senderAddrText, { color: palette.warn }]}>
                  尚未连接邮箱，点击前往连接
                </Text>
                <AppIcon name="chevrons-right" size={16} color={palette.warn} />
              </Pressable>
            )}
          </View>

          {/* To */}
          {renderChipSection(
            "收件人 *",
            toList,
            setToList,
            toInput,
            setToInput,
            "输入邮箱地址，回车或逗号分隔",
          )}

          {/* Collapsible Cc / Bcc */}
          <Pressable
            accessibilityRole="button"
            onPress={() => setShowCcBcc((v) => !v)}
            style={styles.ccToggleRow}
          >
            <Text style={[styles.ccToggleText, { color: palette.accentInk }]}>
              {showCcBcc ? "收起 抄送 / 密送" : "添加 抄送 (Cc) / 密送 (Bcc)"}
            </Text>
            <AppIcon
              name={showCcBcc ? "chevron-up" : "chevron-down"}
              size={15}
              color={palette.accentInk}
            />
          </Pressable>

          {showCcBcc ? (
            <>
              {renderChipSection(
                "抄送 (Cc)",
                ccList,
                setCcList,
                ccInput,
                setCcInput,
                "添加抄送邮箱",
              )}
              {renderChipSection(
                "密送 (Bcc)",
                bccList,
                setBccList,
                bccInput,
                setBccInput,
                "添加密送邮箱",
              )}
            </>
          ) : null}

          {/* Subject */}
          <View
            style={[
              styles.fieldCard,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <Text style={[styles.fieldLabel, { color: palette.muted }]}>主题 *</Text>
            <TextInput
              value={subject}
              onChangeText={setSubject}
              placeholder="输入邮件主题"
              placeholderTextColor={palette.disabledFg}
              style={[styles.singleInput, { color: palette.ink }]}
            />
          </View>

          {/* Plain Text Body */}
          <View
            style={[
              styles.fieldCard,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <Text style={[styles.fieldLabel, { color: palette.muted }]}>纯文本正文 *</Text>
            <TextInput
              value={text}
              onChangeText={setText}
              placeholder="输入正文内容…"
              placeholderTextColor={palette.disabledFg}
              multiline
              textAlignVertical="top"
              style={[styles.bodyInput, { color: palette.ink }]}
            />
          </View>

          {activeSender?.signature?.trim() ? (
            <View
              style={[
                styles.fieldCard,
                { backgroundColor: palette.card, borderColor: palette.layoutBorder },
              ]}
            >
              <View style={styles.sigRow}>
                <View style={styles.flex}>
                  <Text style={[styles.sigTitle, { color: palette.ink }]}>附加本邮箱签名</Text>
                  <Text style={[styles.sigSubtitle, { color: palette.muted }]}>
                    {includeSignature
                      ? "回复时位于本次正文末尾"
                      : "本次草稿不附加签名"}
                  </Text>
                </View>
                <Switch
                  value={includeSignature}
                  disabled={submitting}
                  onValueChange={setIncludeSignature}
                  trackColor={{ false: palette.uiBorder, true: palette.accent }}
                />
              </View>

              {includeSignature ? (
                <View
                  style={[
                    styles.sigPreviewBox,
                    {
                      backgroundColor: palette.surfaceSubtle,
                      borderColor: palette.layoutBorder,
                    },
                  ]}
                >
                  <Text numberOfLines={3} style={[styles.sigPreviewText, { color: palette.muted }]}>
                    {activeSender.signature}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}

          {/* Attachments */}
          <View
            style={[
              styles.fieldCard,
              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
            ]}
          >
            <View style={styles.attHeadRow}>
              <View>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                  附件（{files.length}/10 个 · {formatBytes(totalAttachmentBytes)} / 20 MB）
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                disabled={pickingFiles || submitting}
                onPress={() => void handlePickDocuments()}
                style={[
                  styles.pickBtn,
                  {
                    backgroundColor: palette.btnSecondaryBg,
                    borderColor: palette.btnSecondaryBorder,
                  },
                ]}
              >
                {pickingFiles ? (
                  <ActivityIndicator size="small" color={palette.btnSecondaryFg} />
                ) : (
                  <>
                    <AppIcon name="paperclip" size={14} color={palette.btnSecondaryFg} />
                    <Text style={[styles.pickBtnText, { color: palette.btnSecondaryFg }]}>
                      添加附件
                    </Text>
                  </>
                )}
              </Pressable>
            </View>

            {loadingForwardAtts ? (
              <View style={styles.loadingAttRow}>
                <ActivityIndicator size="small" color={palette.accent} />
                <Text style={[styles.loadingAttText, { color: palette.muted }]}>
                  正在携带原邮件安全附件…
                </Text>
              </View>
            ) : null}

            {files.length > 0 ? (
              <View style={styles.attList}>
                {files.map((file, idx) => (
                  <View
                    key={`${file.name}-${idx}`}
                    style={[
                      styles.attItem,
                      {
                        backgroundColor: palette.surfaceSubtle,
                        borderColor: palette.layoutBorder,
                      },
                    ]}
                  >
                    <AppIcon name="paperclip" size={14} color={palette.muted} />
                    <Text numberOfLines={1} style={[styles.attName, { color: palette.ink }]}>
                      {file.name}
                    </Text>
                    <Text style={[styles.attSize, { color: palette.muted }]}>
                      {formatBytes(file.size)}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`移除 ${file.name}`}
                      onPress={() => setFiles((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <AppIcon name="close" size={16} color={palette.danger} />
                    </Pressable>
                  </View>
                ))}
              </View>
            ) : null}
          </View>

          {warningNotice ? (
            <View
              style={[
                styles.msgBox,
                { backgroundColor: palette.warnBg, borderColor: palette.warnBorder },
              ]}
            >
              <Text style={[styles.msgText, { color: palette.warn }]}>{warningNotice}</Text>
            </View>
          ) : null}

          {error ? (
            <View
              style={[
                styles.msgBox,
                { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
              ]}
            >
              <Text style={[styles.msgText, { color: palette.danger }]}>{error}</Text>
            </View>
          ) : null}
        </ScrollView>

        {/* Bottom Submit Dock */}
        <View
          style={[
            styles.bottomDock,
            {
              backgroundColor: palette.card,
              borderTopColor: palette.layoutBorder,
              paddingBottom: Math.max(14, insets.bottom + 8),
            },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            disabled={submitting || loadingForwardAtts}
            onPress={() => void handleSubmitDraft()}
            style={[
              styles.submitBtn,
              {
                backgroundColor:
                  submitting || loadingForwardAtts ? palette.disabledBg : palette.accent,
              },
            ]}
          >
            {submitting ? (
              <ActivityIndicator size="small" color={palette.accentPrimaryFg} />
            ) : (
              <>
                <AppIcon name="shield" size={18} color={palette.accentPrimaryFg} />
                <Text style={[styles.submitText, { color: palette.accentPrimaryFg }]}>
                  生成待确认草稿
                </Text>
              </>
            )}
          </Pressable>
        </View>
      </KeyboardAvoidingView>

      {/* Sender Connection Picker Modal */}
      <Modal
        visible={pickerOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setPickerOpen(false)}
      >
        <View style={[styles.modalOverlay, { backgroundColor: palette.overlay }]}>
          <Pressable style={styles.flex} onPress={() => setPickerOpen(false)} />
          <View
            style={[
              styles.pickerSheet,
              {
                backgroundColor: palette.card,
                borderColor: palette.layoutBorder,
                paddingBottom: Math.max(20, insets.bottom + 10),
              },
            ]}
          >
            <Text style={[styles.pickerTitle, { color: palette.ink }]}>选择发件连接</Text>
            <ScrollView contentContainerStyle={{ gap: 8 }}>
              {senderInboxes.map((box) => {
                const selected = box.id === activeSender?.id;
                return (
                  <Pressable
                    key={box.id}
                    accessibilityRole="button"
                    onPress={() => {
                      setMailboxId(box.id as MailboxId);
                      setPickerOpen(false);
                    }}
                    style={[
                      styles.pickerRow,
                      {
                        backgroundColor: selected ? palette.accentSelected : palette.surfaceSubtle,
                        borderColor: selected ? palette.accentBorder : palette.layoutBorder,
                      },
                    ]}
                  >
                    <View style={styles.flex}>
                      <Text numberOfLines={1} style={[styles.senderAddrText, { color: palette.ink }]}>
                        {box.address}
                      </Text>
                      <Text style={[styles.senderProtoText, { color: palette.muted }]}>
                        {protocolLabel(box.provider)}
                      </Text>
                    </View>
                    {selected ? <AppIcon name="check" size={18} color={palette.accent} /> : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>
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
  },
  closeBtn: {
    width: 38,
    height: 38,
    alignItems: "center",
    justifyContent: "center",
  },
  topTitle: {
    fontSize: 17,
    fontWeight: "800",
  },
  topRightPlaceholder: {
    width: 38,
  },
  scrollBody: {
    padding: 14,
    paddingBottom: 24,
    gap: 10,
  },
  gateNotice: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  gateNoticeText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
    fontWeight: "600",
  },
  fieldCard: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  fieldLabel: {
    fontSize: 12,
    fontWeight: "700",
  },
  senderPicker: {
    minHeight: 46,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  senderAddrText: {
    fontSize: 14,
    fontWeight: "700",
  },
  senderProtoText: {
    fontSize: 11,
    marginTop: 2,
  },
  chipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  addrChip: {
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  addrChipText: {
    fontSize: 12,
    fontWeight: "700",
  },
  addrInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  singleInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 4,
  },
  addAddrBtn: {
    borderRadius: RADIUS.sm,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  addAddrText: {
    fontSize: 12,
    fontWeight: "700",
  },
  ccToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 4,
    paddingHorizontal: 4,
  },
  ccToggleText: {
    fontSize: 12,
    fontWeight: "700",
  },
  bodyInput: {
    minHeight: 170,
    fontSize: 14,
    lineHeight: 22,
    paddingTop: 2,
  },
  sigRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  sigTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  sigSubtitle: {
    fontSize: 11,
    marginTop: 2,
  },
  sigPreviewBox: {
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  sigPreviewText: {
    fontSize: 12,
    lineHeight: 17,
  },
  attHeadRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  pickBtn: {
    minHeight: 34,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  pickBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  loadingAttRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  loadingAttText: {
    fontSize: 12,
  },
  attList: {
    gap: 6,
  },
  attItem: {
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  attName: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  attSize: {
    fontSize: 11,
    fontFamily: MONO_FONT,
  },
  msgBox: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 11,
  },
  msgText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
  },
  bottomDock: {
    borderTopWidth: 1,
    paddingHorizontal: 16,
    paddingTop: 10,
  },
  submitBtn: {
    minHeight: 48,
    borderRadius: RADIUS.md,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  submitText: {
    fontSize: 15,
    fontWeight: "800",
  },
  modalOverlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  pickerSheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: 1,
    padding: 18,
    gap: 10,
    maxHeight: "65%",
  },
  pickerTitle: {
    fontSize: 17,
    fontWeight: "800",
  },
  pickerRow: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
});
