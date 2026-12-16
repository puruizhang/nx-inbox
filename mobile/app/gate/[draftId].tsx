import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useLocalSearchParams, useRouter } from "expo-router";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  DRAFT_FAILURE_MESSAGES,
  type DraftId,
  type RejectReason,
} from "@contract/index";
import { ApiError, mobileApi } from "@/api/client";
import {
  classifyRecipients,
  computeRemainingMs,
  formatCountdownMmSs,
  splitPlaceholderSegments,
  type RecipientTag,
} from "@/api/url-and-gate-utils";
import { AppIcon } from "@/components/AppIcon";
import { RejectReasonSheet } from "@/components/RejectReasonSheet";
import { TactileSendSlider } from "@/components/TactileSendSlider";
import { useActiveInstance, useAppStore, useDraftGateMachine } from "@/state/app-store";
import { computeBlockingCodes } from "@/state/gate-machine";
import { draftDetailQueryKey, purgeDraftMemory, queryClient } from "@/state/query-client";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export default function DraftGateScreen() {
  const palette = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ draftId: string }>();
  const draftId = decodeURIComponent(String(params.draftId ?? "")) as DraftId;

  const activeInstance = useActiveInstance();
  const biometricGateEnabled = useAppStore((s) => s.biometricGateEnabled);
  const clockOffsets = useAppStore((s) => s.clockOffsetByInstance);

  const [gateState, dispatch] = useDraftGateMachine();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [actionError, setActionError] = useState("");
  const [dryRunToast, setDryRunToast] = useState("");
  const [biometricPending, setBiometricPending] = useState(false);
  const [rejectSheetOpen, setRejectSheetOpen] = useState(false);
  const [rejectSubmitting, setRejectSubmitting] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const detailQuery = useQuery({
    queryKey: draftDetailQueryKey(activeInstance?.id ?? "none", draftId),
    enabled: Boolean(activeInstance) && Boolean(draftId),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    queryFn: async () => {
      if (!activeInstance) throw new Error("未连接服务器实例");
      return mobileApi.getDraftDetail(activeInstance.id, draftId);
    },
  });

  useEffect(() => {
    return () => {
      if (activeInstance) {
        purgeDraftMemory(activeInstance.id, draftId);
      }
    };
  }, [activeInstance, draftId]);

  const clockOffsetMs = detailQuery.data?.clockOffsetMs ?? (activeInstance ? (clockOffsets[activeInstance.id] ?? 0) : 0);

  useEffect(() => {
    if (detailQuery.isLoading) {
      dispatch({ type: "LOAD_START" });
      return;
    }
    if (detailQuery.isError) {
      const err = detailQuery.error;
      if (err instanceof ApiError && err.status === 403) {
        dispatch({ type: "LOAD_FORBIDDEN", message: err.message });
      } else {
        dispatch({
          type: "LOAD_ERROR",
          error: err instanceof ApiError ? err.code : "load_failed",
          message: err instanceof Error ? err.message : "读取草稿快照失败",
        });
      }
      return;
    }
    if (detailQuery.data) {
      const { draft } = detailQuery.data;
      const rem = computeRemainingMs(draft.expiresAt, detailQuery.data.clockOffsetMs, Date.now());
      dispatch({
        type: "LOAD_SUCCESS",
        draftId: draft.id,
        status: draft.status,
        rejectReason: draft.rejectReason,
        remainingMs: rem,
        preserveDryRunOnce: true,
      });
    }
  }, [detailQuery.isLoading, detailQuery.isError, detailQuery.error, detailQuery.data, dispatch]);

  const draft = detailQuery.data?.draft ?? null;
  const quota = detailQuery.data?.quota ?? null;
  const ruleWarnings = detailQuery.data?.ruleWarnings ?? [];

  const remainingMs = draft ? computeRemainingMs(draft.expiresAt, clockOffsetMs, nowMs) : 0;

  useEffect(() => {
    if (gateState.kind === "prepared" && draft && remainingMs <= 0) {
      dispatch({ type: "TICK_EXPIRED" });
    }
  }, [gateState.kind, draft, remainingMs, dispatch]);

  const isOffline = detailQuery.isPaused;
  const blockingCodes = useMemo(() => {
    if (!draft) return [];
    return computeBlockingCodes({
      ruleWarnings,
      quotaRemaining: quota?.remaining ?? 0,
      remainingMs,
      isOffline,
    });
  }, [draft, ruleWarnings, quota?.remaining, remainingMs, isOffline]);

  const lockReason = useMemo(() => {
    if (gateState.kind !== "prepared") return null;
    if (isOffline) return "网络离线，无法安全校验外发";
    if (remainingMs <= 0) return "草稿已过 30 分钟有效期";
    if (ruleWarnings.length > 0) return `规则拦截：${ruleWarnings[0].message}`;
    if (quota && quota.remaining <= 0) return "本小时发送配额已用尽";
    if (blockingCodes.length > 0) return "存在未解除的发送限制";
    return null;
  }, [gateState.kind, isOffline, remainingMs, ruleWarnings, quota, blockingCodes]);

  const isCrossPersonApproval = Boolean(
    draft?.ownerEmail &&
      activeInstance &&
      draft.ownerEmail.trim().toLowerCase() !== activeInstance.userEmail.trim().toLowerCase(),
  );

  const effectiveDryRun = Boolean(
    draft?.dryRun || (gateState.kind === "prepared" && gateState.dryRunOnce),
  );

  const handleSlideSend = async () => {
    if (!activeInstance || !draft || gateState.kind !== "prepared") return;
    setActionError("");
    setDryRunToast("");
    dispatch({ type: "SUBMIT_START" });

    try {
      const dryRunRequested = gateState.dryRunOnce;
      const res = await mobileApi.sendDraft(activeInstance.id, draft.id, {
        confirmed: true,
        ...(dryRunRequested ? { dryRun: true } : {}),
      });

      if (res.dryRun || !res.sent) {
        setDryRunToast("单次 Dry-Run 模拟通过：未真实外发，草稿仍保持待确认。");
        dispatch({ type: "SEND_DRY_RUN_OK", draftId: draft.id });
        void detailQuery.refetch();
        return;
      }

      // Immediately purge sensitive plaintext snapshot from TanStack Query memory.
      purgeDraftMemory(activeInstance.id, draft.id);
      void queryClient.invalidateQueries({ queryKey: ["gate-queue"] });
      dispatch({
        type: "SEND_SUCCESS",
        draftId: draft.id,
        sentMailboxId: res.sentMailboxId,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 409 && err.code === "send_in_progress") {
          dispatch({ type: "SEND_LOCKED", draftId: draft.id });
          setActionError("检测到投递进行中（409），已锁定防重，请稍后手动刷新。");
          return;
        }
        if (err.status === 409 && err.code === "send_outcome_unknown") {
          dispatch({ type: "SEND_UNKNOWN", draftId: draft.id });
          setActionError(DRAFT_FAILURE_MESSAGES.send_outcome_unknown);
          return;
        }
        const mapped = DRAFT_FAILURE_MESSAGES[err.code];
        setActionError(mapped ?? err.message);
      } else {
        setActionError(err instanceof Error ? err.message : "发送失败，请重试");
      }
      dispatch({ type: "SUBMIT_ABORT" });
    }
  };

  const handleConfirmReject = async (reason?: RejectReason) => {
    if (!activeInstance || !draft || rejectSubmitting) return;
    setRejectSubmitting(true);
    setActionError("");
    try {
      const res = await mobileApi.rejectDraft(activeInstance.id, draft.id, reason);
      setRejectSheetOpen(false);
      purgeDraftMemory(activeInstance.id, draft.id);
      void queryClient.invalidateQueries({ queryKey: ["gate-queue"] });
      dispatch({
        type: "REJECT_SUCCESS",
        draftId: draft.id,
        rejectReason: res.reason,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "拒绝失败");
    } finally {
      setRejectSubmitting(false);
    }
  };

  const renderRecipientGroup = (label: string, list: string[], sender: string) => {
    if (!list.length) {
      return (
        <View style={styles.fieldBlock}>
          <Text style={[styles.fieldKey, { color: palette.muted }]}>{label}</Text>
          <Text style={[styles.fieldEmpty, { color: palette.disabledFg }]}>无</Text>
        </View>
      );
    }
    const tagged: RecipientTag[] = classifyRecipients(list, sender);
    return (
      <View style={styles.fieldBlock}>
        <Text style={[styles.fieldKey, { color: palette.muted }]}>
          {label}（{tagged.length}）
        </Text>
        <View style={styles.recipientChipsWrap}>
          {tagged.map((rec, idx) => (
            <View
              key={`${rec.raw}-${idx}`}
              style={[
                styles.recipientChip,
                {
                  backgroundColor: rec.isExternal ? palette.warnBg : palette.surfaceSubtle,
                  borderColor: rec.isExternal ? palette.warnBorder : palette.layoutBorder,
                },
              ]}
            >
              <Text
                selectable
                style={[
                  styles.recipientText,
                  { color: rec.isExternal ? palette.warn : palette.ink },
                ]}
              >
                {rec.raw}
              </Text>
              {rec.isExternal ? (
                <View style={[styles.externalBadge, { backgroundColor: palette.warn }]}>
                  <Text style={styles.externalBadgeText}>外域</Text>
                </View>
              ) : null}
            </View>
          ))}
        </View>
      </View>
    );
  };

  const bodySegments = useMemo(
    () => (draft?.text ? splitPlaceholderSegments(draft.text) : []),
    [draft?.text],
  );

  const countdownBg =
    gateState.kind === "sending"
      ? palette.infoBg
      : gateState.kind === "sent"
        ? palette.okBg
        : gateState.kind === "send_unknown" ||
            gateState.kind === "rejected" ||
            gateState.kind === "expired"
          ? palette.dangerBg
          : remainingMs < 3 * 60_000
            ? palette.dangerBg
            : remainingMs < 10 * 60_000
              ? palette.warnBg
              : palette.surfaceTint;

  const countdownFg =
    gateState.kind === "sending"
      ? palette.info
      : gateState.kind === "sent"
        ? palette.ok
        : gateState.kind === "send_unknown" ||
            gateState.kind === "rejected" ||
            gateState.kind === "expired"
          ? palette.danger
          : remainingMs < 3 * 60_000
            ? palette.danger
            : remainingMs < 10 * 60_000
              ? palette.warn
              : palette.accentInk;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]} edges={["top"]}>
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
          <Text style={[styles.topTitle, { color: palette.ink }]}>
            {isCrossPersonApproval ? "审批确认闸门" : "发信确认闸门"}
          </Text>
        </Pressable>

        <View style={[styles.stickyCountdown, { backgroundColor: countdownBg }]}>
          <AppIcon
            name={gateState.kind === "sending" || gateState.kind === "send_unknown" ? "lock" : "clock"}
            size={14}
            color={countdownFg}
          />
          <Text style={[styles.countdownNum, { color: countdownFg }]}>
            {gateState.kind === "sent"
              ? "已发送"
              : gateState.kind === "rejected"
                ? "已拒绝"
                : gateState.kind === "sending"
                  ? "投递中 409"
                  : gateState.kind === "send_unknown"
                    ? "结果未知"
                    : gateState.kind === "expired"
                      ? "已过期"
                      : draft
                        ? formatCountdownMmSs(remainingMs)
                        : "--:--"}
          </Text>
        </View>
      </View>

      {gateState.kind === "loading" ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={palette.accent} size="large" />
          <Text style={[styles.centerSub, { color: palette.muted }]}>
            正在从服务端读取不可变加密草稿快照…
          </Text>
        </View>
      ) : gateState.kind === "forbidden" ? (
        <View style={styles.centerBox}>
          <AppIcon name="lock" size={32} color={palette.danger} />
          <Text style={[styles.centerTitle, { color: palette.ink }]}>无权确认此邮箱草稿</Text>
          <Text style={[styles.centerSub, { color: palette.muted }]}>
            {gateState.message ?? "你没有确认这只邮箱的授权，或当前不是登录会话。"}
          </Text>
        </View>
      ) : gateState.kind === "error" ? (
        <View style={styles.centerBox}>
          <AppIcon name="warn" size={32} color={palette.danger} />
          <Text style={[styles.centerTitle, { color: palette.ink }]}>无法加载草稿快照</Text>
          <Text style={[styles.centerSub, { color: palette.muted }]}>{gateState.message}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void detailQuery.refetch()}
            style={[styles.retryBtn, { backgroundColor: palette.accent }]}
          >
            <Text style={[styles.retryBtnText, { color: palette.accentPrimaryFg }]}>重新拉取</Text>
          </Pressable>
        </View>
      ) : gateState.kind === "sent" ? (
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View
            style={[
              styles.statusCard,
              { backgroundColor: palette.okBg, borderColor: palette.okBorder },
            ]}
          >
            <AppIcon name="check" size={26} color={palette.ok} />
            <Text style={[styles.statusCardTitle, { color: palette.ok }]}>邮件已提交发送</Text>
            <Text style={[styles.statusCardBody, { color: palette.ink }]}>
              服务端已按隐私策略清除正文与附件密文快照，移动端 TanStack Query 内存已同步销毁。
            </Text>
            <Text style={[styles.monoId, { color: palette.muted }]}>draft_id: {gateState.draftId}</Text>
          </View>

          <Pressable
            accessibilityRole="button"
            onPress={() => router.replace("/(tabs)/gate")}
            style={[styles.returnBtn, { backgroundColor: palette.accent }]}
          >
            <Text style={[styles.returnBtnText, { color: palette.accentPrimaryFg }]}>
              返回闸门队列
            </Text>
          </Pressable>
        </ScrollView>
      ) : (
        <>
          <ScrollView
            contentContainerStyle={styles.scrollContent}
            refreshControl={
              <RefreshControl
                refreshing={detailQuery.isRefetching}
                onRefresh={() => void detailQuery.refetch()}
                tintColor={palette.accent}
              />
            }
          >
            <View
              style={[
                styles.lockBanner,
                { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
              ]}
            >
              <AppIcon name="lock" size={16} color={palette.accent} />
              <Text style={[styles.lockBannerText, { color: palette.muted }]}>
                服务端只读加密快照 · 不可编辑正文或增删附件 · 正文绝不落盘 SQLite
              </Text>
            </View>

            {gateState.kind === "sending" ? (
              <View
                style={[
                  styles.statusCard,
                  { backgroundColor: palette.infoBg, borderColor: palette.infoBorder },
                ]}
              >
                <AppIcon name="clock" size={22} color={palette.info} />
                <Text style={[styles.statusCardTitle, { color: palette.info }]}>
                  正在投递中（409 并发锁定）
                </Text>
                <Text style={[styles.statusCardBody, { color: palette.ink }]}>
                  服务端正在提交 SMTP 投递，严禁自动重试或重复触发。请点击下方手动刷新确认最终结果。
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void detailQuery.refetch()}
                  style={[
                    styles.manualRefreshBtn,
                    { backgroundColor: palette.card, borderColor: palette.infoBorder },
                  ]}
                >
                  <AppIcon name="refresh" size={16} color={palette.info} />
                  <Text style={[styles.manualRefreshText, { color: palette.info }]}>
                    手动刷新状态
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {gateState.kind === "send_unknown" ? (
              <View
                style={[
                  styles.statusCard,
                  { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
                ]}
              >
                <AppIcon name="warning" size={22} color={palette.danger} />
                <Text style={[styles.statusCardTitle, { color: palette.danger }]}>
                  上游投递结果未知（已锁定防重发）
                </Text>
                <Text style={[styles.statusCardBody, { color: palette.ink }]}>
                  投递过程中连接中断或超时，系统已锁定该草稿以防止重复外发。请先前往已发送文件夹核对是否已送达，再决定是否重新起草。
                </Text>
              </View>
            ) : null}

            {gateState.kind === "rejected" ? (
              <View
                style={[
                  styles.statusCard,
                  { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
                ]}
              >
                <AppIcon name="close" size={22} color={palette.danger} />
                <Text style={[styles.statusCardTitle, { color: palette.danger }]}>
                  草稿已拒绝 / 废弃
                </Text>
                <Text style={[styles.statusCardBody, { color: palette.ink }]}>
                  {gateState.rejectReason
                    ? `原因码：${gateState.rejectReason}`
                    : "已废弃，不能再外发。"}
                </Text>
              </View>
            ) : null}

            {gateState.kind === "expired" ? (
              <View
                style={[
                  styles.statusCard,
                  { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
                ]}
              >
                <AppIcon name="clock" size={22} color={palette.danger} />
                <Text style={[styles.statusCardTitle, { color: palette.danger }]}>
                  30 分钟确认窗口已过期
                </Text>
                <Text style={[styles.statusCardBody, { color: palette.ink }]}>
                  此草稿已失效并停止外发，如需发送请重新起草。
                </Text>
              </View>
            ) : null}

            {dryRunToast ? (
              <View
                style={[
                  styles.toastCard,
                  { backgroundColor: palette.okBg, borderColor: palette.okBorder },
                ]}
              >
                <AppIcon name="check" size={18} color={palette.ok} />
                <Text style={[styles.toastText, { color: palette.ok }]}>{dryRunToast}</Text>
              </View>
            ) : null}

            {actionError ? (
              <View
                style={[
                  styles.toastCard,
                  { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
                ]}
              >
                <AppIcon name="warn" size={18} color={palette.danger} />
                <Text style={[styles.toastText, { color: palette.danger }]}>{actionError}</Text>
              </View>
            ) : null}

            {ruleWarnings.length > 0 && gateState.kind === "prepared" ? (
              <View
                style={[
                  styles.warningCard,
                  { backgroundColor: palette.dangerBg, borderColor: palette.dangerBorder },
                ]}
              >
                <View style={styles.warningHead}>
                  <AppIcon name="warn" size={18} color={palette.danger} />
                  <Text style={[styles.warningTitle, { color: palette.danger }]}>
                    出站规则硬拦截（{ruleWarnings.length} 项）
                  </Text>
                </View>
                {ruleWarnings.map((w) => (
                  <View key={w.code} style={styles.warningRow}>
                    <Text style={[styles.warningBullet, { color: palette.danger }]}>•</Text>
                    <Text style={[styles.warningMsg, { color: palette.ink }]}>
                      {w.message} <Text style={{ fontFamily: MONO_FONT, color: palette.muted }}>({w.code})</Text>
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {draft ? (
              <View
                style={[
                  styles.snapshotCard,
                  { backgroundColor: palette.card, borderColor: palette.layoutBorder },
                ]}
              >
                <View style={styles.quotaRow}>
                  <Text style={[styles.monoId, { color: palette.muted }]}>{draft.id}</Text>
                  {quota ? (
                    <Text
                      style={[
                        styles.quotaText,
                        { color: quota.remaining === 0 ? palette.danger : palette.accentInk },
                      ]}
                    >
                      本小时配额 {quota.remaining} / {quota.limit}
                    </Text>
                  ) : null}
                </View>

                <Text style={[styles.subjectText, { color: palette.ink }]}>
                  {draft.subject || "（无主题）"}
                </Text>

                <View style={[styles.divider, { backgroundColor: palette.layoutBorder }]} />

                <View style={styles.fieldBlock}>
                  <Text style={[styles.fieldKey, { color: palette.muted }]}>发件人 (From)</Text>
                  <Text selectable style={[styles.fieldVal, { color: palette.ink }]}>
                    {draft.from || draft.mailboxId}
                  </Text>
                </View>

                {draft.ownerEmail ? (
                  <View style={styles.fieldBlock}>
                    <Text style={[styles.fieldKey, { color: palette.muted }]}>起草人</Text>
                    <Text style={[styles.fieldVal, { color: palette.info }]}>{draft.ownerEmail}</Text>
                  </View>
                ) : null}

                {renderRecipientGroup("收件人 (To)", draft.to, draft.from)}
                {renderRecipientGroup("抄送 (Cc)", draft.cc, draft.from)}
                {renderRecipientGroup("密送 (Bcc)", draft.bcc, draft.from)}

                <View style={styles.fieldBlock}>
                  <Text style={[styles.fieldKey, { color: palette.muted }]}>
                    附件清单（{draft.attachments?.length ?? 0}）
                  </Text>
                  {draft.attachments?.length ? (
                    <View style={styles.attachmentList}>
                      {draft.attachments.map((file, idx) => (
                        <View
                          key={`${file.name}-${idx}`}
                          style={[
                            styles.attachmentRow,
                            {
                              backgroundColor: palette.surfaceSubtle,
                              borderColor: palette.layoutBorder,
                            },
                          ]}
                        >
                          <AppIcon name="paperclip" size={14} color={palette.muted} />
                          <Text numberOfLines={1} style={[styles.attachmentName, { color: palette.ink }]}>
                            {file.name}
                          </Text>
                          <Text style={[styles.attachmentSize, { color: palette.muted }]}>
                            {formatBytes(file.size)}
                          </Text>
                        </View>
                      ))}
                    </View>
                  ) : (
                    <Text style={[styles.fieldEmpty, { color: palette.disabledFg }]}>无附件</Text>
                  )}
                </View>

                <View style={styles.fieldBlock}>
                  <Text style={[styles.fieldKey, { color: palette.muted }]}>不可变正文快照</Text>
                  <View
                    style={[
                      styles.bodyBox,
                      {
                        backgroundColor: palette.surfaceSubtle,
                        borderColor: palette.layoutBorder,
                      },
                    ]}
                  >
                    {draft.text ? (
                      <Text selectable style={[styles.bodyText, { color: palette.ink }]}>
                        {bodySegments.map((seg, i) =>
                          seg.isPlaceholder ? (
                            <Text
                              key={i}
                              style={[
                                styles.placeholderHighlight,
                                {
                                  backgroundColor: palette.dangerBg,
                                  color: palette.danger,
                                },
                              ]}
                            >
                              {seg.text}
                            </Text>
                          ) : (
                            <Text key={i}>{seg.text}</Text>
                          ),
                        )}
                      </Text>
                    ) : (
                      <Text style={[styles.fieldEmpty, { color: palette.danger }]}>（正文为空）</Text>
                    )}
                  </View>
                </View>
              </View>
            ) : null}

            {gateState.kind === "prepared" && draft ? (
              <View
                style={[
                  styles.dryRunToggleCard,
                  {
                    backgroundColor: gateState.dryRunOnce ? palette.warnBg : palette.card,
                    borderColor: gateState.dryRunOnce ? palette.warnBorder : palette.layoutBorder,
                  },
                ]}
              >
                <View style={styles.dryRunCopy}>
                  <Text style={[styles.dryRunTitle, { color: palette.ink }]}>
                    仅本次模拟发送 (Dry-Run)
                  </Text>
                  <Text style={[styles.dryRunSub, { color: palette.muted }]}>
                    {draft.dryRun
                      ? "服务器全局已处于 DRY-RUN 模式，本次不会真实发信"
                      : "开启后仅做一次规则与通道演练，滑轨变为琥珀色，草稿仍可随后真发"}
                  </Text>
                </View>
                <Switch
                  value={effectiveDryRun}
                  disabled={draft.dryRun || gateState.submitting}
                  onValueChange={(next) =>
                    dispatch({ type: "TOGGLE_DRY_RUN_ONCE", dryRunOnce: next })
                  }
                  trackColor={{ false: palette.uiBorder, true: palette.warn }}
                />
              </View>
            ) : null}
          </ScrollView>

          {gateState.kind === "prepared" || gateState.kind === "sending" ? (
            <View
              style={[
                styles.bottomDock,
                {
                  backgroundColor: palette.card,
                  borderTopColor: palette.layoutBorder,
                  paddingBottom: Math.max(16, insets.bottom + 8),
                },
              ]}
            >
              {biometricPending ? (
                <Text style={[styles.bioHint, { color: palette.accent }]}>
                  正在等待 Face ID / 生物识别确认…
                </Text>
              ) : null}

              <TactileSendSlider
                dryRun={effectiveDryRun}
                biometricEnabled={biometricGateEnabled}
                lockedReason={lockReason}
                submitting={gateState.kind === "prepared" ? gateState.submitting : false}
                sendingInProgress={gateState.kind === "sending"}
                onTriggerSend={handleSlideSend}
                onBiometricStateChange={setBiometricPending}
              />

              {gateState.kind === "prepared" ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={gateState.submitting}
                  onPress={() => setRejectSheetOpen(true)}
                  style={[
                    styles.rejectBtn,
                    {
                      backgroundColor: palette.btnDangerBg,
                      borderColor: palette.btnDangerBorder,
                    },
                  ]}
                >
                  <AppIcon name="close" size={16} color={palette.btnDangerFg} />
                  <Text style={[styles.rejectBtnText, { color: palette.btnDangerFg }]}>
                    {isCrossPersonApproval ? "拒绝该跨人审批（需选原因码）" : "废弃这封草稿"}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </>
      )}

      <RejectReasonSheet
        visible={rejectSheetOpen}
        requireReason={isCrossPersonApproval}
        submitting={rejectSubmitting}
        onClose={() => setRejectSheetOpen(false)}
        onConfirmReject={handleConfirmReject}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    minHeight: 54,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  backBtn: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingRight: 8,
  },
  topTitle: {
    fontSize: 16,
    fontWeight: "800",
  },
  stickyCountdown: {
    borderRadius: RADIUS.pill,
    paddingHorizontal: 10,
    paddingVertical: 5,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  countdownNum: {
    fontSize: 13,
    fontWeight: "800",
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  centerBox: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 28,
    gap: 10,
  },
  centerTitle: {
    fontSize: 18,
    fontWeight: "700",
  },
  centerSub: {
    fontSize: 13,
    textAlign: "center",
    lineHeight: 19,
  },
  retryBtn: {
    minHeight: 44,
    paddingHorizontal: 20,
    borderRadius: RADIUS.md,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 6,
  },
  retryBtnText: { fontSize: 14, fontWeight: "700" },
  scrollContent: {
    padding: 16,
    paddingBottom: 24,
    gap: 12,
  },
  lockBanner: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  lockBannerText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  statusCard: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 16,
    gap: 8,
  },
  statusCardTitle: {
    fontSize: 16,
    fontWeight: "800",
  },
  statusCardBody: {
    fontSize: 13,
    lineHeight: 19,
  },
  manualRefreshBtn: {
    alignSelf: "flex-start",
    minHeight: 40,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 4,
  },
  manualRefreshText: {
    fontSize: 13,
    fontWeight: "700",
  },
  toastCard: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  toastText: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
    lineHeight: 18,
  },
  warningCard: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 14,
    gap: 8,
  },
  warningHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  warningTitle: {
    fontSize: 14,
    fontWeight: "800",
  },
  warningRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    paddingLeft: 4,
  },
  warningBullet: {
    fontSize: 14,
    fontWeight: "800",
  },
  warningMsg: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  snapshotCard: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  quotaRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  monoId: {
    fontSize: 11,
    fontFamily: MONO_FONT,
  },
  quotaText: {
    fontSize: 12,
    fontWeight: "700",
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  subjectText: {
    fontSize: 18,
    fontWeight: "800",
    lineHeight: 24,
  },
  divider: {
    height: 1,
  },
  fieldBlock: {
    gap: 5,
  },
  fieldKey: {
    fontSize: 12,
    fontWeight: "700",
  },
  fieldVal: {
    fontSize: 14,
    lineHeight: 20,
  },
  fieldEmpty: {
    fontSize: 13,
  },
  recipientChipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  recipientChip: {
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  recipientText: {
    fontSize: 13,
    fontWeight: "600",
  },
  externalBadge: {
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  externalBadgeText: {
    color: "#ffffff",
    fontSize: 10,
    fontWeight: "800",
  },
  attachmentList: {
    gap: 6,
  },
  attachmentRow: {
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  attachmentName: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  attachmentSize: {
    fontSize: 12,
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  bodyBox: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 14,
  },
  bodyText: {
    fontSize: 15,
    lineHeight: 22,
  },
  placeholderHighlight: {
    fontFamily: MONO_FONT,
    fontWeight: "800",
  },
  dryRunToggleCard: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  dryRunCopy: {
    flex: 1,
    gap: 2,
  },
  dryRunTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  dryRunSub: {
    fontSize: 12,
    lineHeight: 17,
  },
  bottomDock: {
    borderTopWidth: 1,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 10,
  },
  bioHint: {
    fontSize: 12,
    fontWeight: "700",
    textAlign: "center",
  },
  rejectBtn: {
    minHeight: 44,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  rejectBtnText: {
    fontSize: 14,
    fontWeight: "700",
  },
  returnBtn: {
    minHeight: 48,
    borderRadius: RADIUS.md,
    alignItems: "center",
    justifyContent: "center",
  },
  returnBtnText: {
    fontSize: 15,
    fontWeight: "700",
  },
});
