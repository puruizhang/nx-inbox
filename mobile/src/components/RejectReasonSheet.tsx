import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { REJECT_REASON_OPTIONS, type RejectReason } from "@contract/index";
import { AppIcon } from "@/components/AppIcon";
import { MONO_FONT, RADIUS, useTheme } from "@/theme/tokens";

interface RejectReasonSheetProps {
  visible: boolean;
  requireReason: boolean;
  submitting: boolean;
  initialReason?: RejectReason;
  onClose: () => void;
  onConfirmReject: (reason?: RejectReason) => Promise<void>;
}

export function RejectReasonSheet({
  visible,
  requireReason,
  submitting,
  initialReason,
  onClose,
  onConfirmReject,
}: RejectReasonSheetProps) {
  const palette = useTheme();
  const insets = useSafeAreaInsets();
  const [selected, setSelected] = useState<RejectReason | undefined>(
    initialReason ?? (requireReason ? undefined : "not_needed"),
  );

  useEffect(() => {
    if (visible) {
      setSelected(initialReason ?? (requireReason ? undefined : "not_needed"));
    }
  }, [visible, initialReason, requireReason]);

  const canSubmit = (!requireReason || Boolean(selected)) && !submitting;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={[styles.backdrop, { backgroundColor: palette.overlay }]}>
        <Pressable style={styles.dismissArea} onPress={submitting ? undefined : onClose} />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: palette.card,
              borderColor: palette.layoutBorder,
              paddingBottom: Math.max(20, insets.bottom + 12),
            },
          ]}
        >
          <View style={styles.handleWrap}>
            <View style={[styles.handle, { backgroundColor: palette.uiBorder }]} />
          </View>

          <View style={styles.header}>
            <View style={styles.headerCopy}>
              <Text style={[styles.title, { color: palette.ink }]}>
                {requireReason ? "拒绝跨人审批草稿" : "废弃待确认草稿"}
              </Text>
              <Text style={[styles.subtitle, { color: palette.muted }]}>
                {requireReason
                  ? "必须选择拒绝原因码。审计日志仅记录原因码，不落盘正文。"
                  : "废弃后草稿将不可再发送，可附带原因码便于审计追溯。"}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭"
              disabled={submitting}
              onPress={onClose}
              style={[styles.closeBtn, { backgroundColor: palette.surfaceSubtle }]}
            >
              <AppIcon name="close" size={18} color={palette.muted} />
            </Pressable>
          </View>

          <View style={styles.options}>
            {REJECT_REASON_OPTIONS.map((option) => {
              const active = selected === option.value;
              return (
                <Pressable
                  key={option.value}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: active }}
                  disabled={submitting}
                  onPress={() => setSelected(option.value)}
                  style={[
                    styles.optionRow,
                    {
                      backgroundColor: active ? palette.dangerBg : palette.surfaceSubtle,
                      borderColor: active ? palette.dangerBorder : palette.layoutBorder,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.radioOuter,
                      { borderColor: active ? palette.danger : palette.uiBorder },
                    ]}
                  >
                    {active ? (
                      <View style={[styles.radioInner, { backgroundColor: palette.danger }]} />
                    ) : null}
                  </View>
                  <View style={styles.optionTextWrap}>
                    <Text style={[styles.optionLabel, { color: palette.ink }]}>
                      {option.label}
                    </Text>
                    <Text style={[styles.optionCode, { color: palette.muted }]}>
                      {option.value}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>

          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              disabled={submitting}
              onPress={onClose}
              style={[
                styles.actionBtn,
                {
                  backgroundColor: palette.btnSecondaryBg,
                  borderColor: palette.btnSecondaryBorder,
                },
              ]}
            >
              <Text style={[styles.actionBtnText, { color: palette.btnSecondaryFg }]}>取消</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSubmit }}
              disabled={!canSubmit}
              onPress={() => void onConfirmReject(selected)}
              style={[
                styles.actionBtn,
                styles.confirmBtn,
                {
                  backgroundColor: canSubmit ? palette.btnDangerBg : palette.disabledBg,
                  borderColor: canSubmit ? palette.btnDangerBorder : palette.uiBorder,
                },
              ]}
            >
              {submitting ? (
                <ActivityIndicator size="small" color={palette.btnDangerFg} />
              ) : (
                <Text
                  style={[
                    styles.actionBtnText,
                    { color: canSubmit ? palette.btnDangerFg : palette.disabledFg },
                  ]}
                >
                  {requireReason ? "确认拒绝" : "确认废弃"}
                </Text>
              )}
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: "flex-end",
  },
  dismissArea: {
    flex: 1,
  },
  sheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: 1,
    paddingHorizontal: 18,
    paddingTop: 8,
  },
  handleWrap: {
    alignItems: "center",
    paddingVertical: 6,
  },
  handle: {
    width: 38,
    height: 4,
    borderRadius: 2,
  },
  header: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
    marginTop: 4,
    marginBottom: 14,
  },
  headerCopy: {
    flex: 1,
    gap: 4,
  },
  title: {
    fontSize: 18,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  options: {
    gap: 8,
    marginBottom: 16,
  },
  optionRow: {
    minHeight: 48,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  radioOuter: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  optionTextWrap: {
    flex: 1,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  optionLabel: {
    fontSize: 15,
    fontWeight: "600",
  },
  optionCode: {
    fontSize: 12,
    fontFamily: MONO_FONT,
  },
  actions: {
    flexDirection: "row",
    gap: 10,
  },
  actionBtn: {
    flex: 1,
    minHeight: 48,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  confirmBtn: {
    flex: 1.4,
  },
  actionBtnText: {
    fontSize: 15,
    fontWeight: "700",
  },
});
