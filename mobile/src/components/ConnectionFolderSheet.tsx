import React, { useMemo } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { FolderRole, MailboxId } from "@contract/index";
import type { MailboxItem } from "@/api/client";
import { AppIcon, type AppIconName } from "@/components/AppIcon";
import {
  connectionStatusLabel,
  protocolLabel,
  resolveFolderLabel,
  sortFoldersByRole,
} from "@/mail/mail-utils";
import { RADIUS, useTheme } from "@/theme/tokens";

export interface ConnectionSummaryItem {
  id: string;
  address: string;
  provider: string;
  status: string;
  enabled: boolean;
  tenant?: string;
}

interface ConnectionFolderSheetProps {
  visible: boolean;
  connections: ConnectionSummaryItem[];
  activeConnectionId: string | null;
  folders: MailboxItem[];
  activeMailboxId: MailboxId | null;
  onSelectConnection: (connectionId: string) => void;
  onSelectFolder: (mailboxId: MailboxId) => void;
  onManageConnections: () => void;
  onClose: () => void;
}

function folderIconName(role?: FolderRole): AppIconName {
  switch (role) {
    case "inbox":
      return "inbox";
    case "sent":
      return "send";
    case "drafts":
      return "draft";
    case "archive":
      return "archive";
    case "junk":
      return "trash";
    default:
      return "folder";
  }
}

export function ConnectionFolderSheet({
  visible,
  connections,
  activeConnectionId,
  folders,
  activeMailboxId,
  onSelectConnection,
  onSelectFolder,
  onManageConnections,
  onClose,
}: ConnectionFolderSheetProps) {
  const palette = useTheme();
  const insets = useSafeAreaInsets();

  const sortedFolders = useMemo(() => sortFoldersByRole(folders), [folders]);

  const healthColor = (status: string, enabled: boolean) => {
    if (!enabled || status === "disabled") return palette.disabledFg;
    if (status === "needs_reauth") return palette.warn;
    if (status === "error") return palette.danger;
    return palette.ok;
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={[styles.backdrop, { backgroundColor: palette.overlay }]}>
        <Pressable style={styles.dismissArea} onPress={onClose} />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: palette.card,
              borderColor: palette.layoutBorder,
              paddingBottom: Math.max(20, insets.bottom + 10),
            },
          ]}
        >
          <View style={styles.handleWrap}>
            <View style={[styles.handle, { backgroundColor: palette.uiBorder }]} />
          </View>

          <View style={styles.sheetHead}>
            <Text style={[styles.sheetTitle, { color: palette.ink }]}>连接与文件夹</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                onClose();
                onManageConnections();
              }}
              style={[
                styles.manageBtn,
                {
                  backgroundColor: palette.accentSelected,
                  borderColor: palette.accentBorder,
                },
              ]}
            >
              <AppIcon name="settings" size={14} color={palette.accentInk} />
              <Text style={[styles.manageBtnText, { color: palette.accentInk }]}>管理邮箱连接</Text>
            </Pressable>
          </View>

          <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollBody}>
            <Text style={[styles.sectionLabel, { color: palette.muted }]}>已连接邮箱</Text>
            {connections.length === 0 ? (
              <View
                style={[
                  styles.emptyBox,
                  { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
                ]}
              >
                <Text style={[styles.emptyText, { color: palette.muted }]}>
                  暂无已连接邮箱，点击右上角「管理邮箱连接」添加 IMAP 或 OAuth 邮箱。
                </Text>
              </View>
            ) : (
              <View style={styles.sectionList}>
                {connections.map((conn) => {
                  const selected = conn.id === activeConnectionId;
                  const dotColor = healthColor(conn.status, conn.enabled);
                  return (
                    <Pressable
                      key={conn.id}
                      accessibilityRole="button"
                      onPress={() => onSelectConnection(conn.id)}
                      style={[
                        styles.rowCard,
                        {
                          backgroundColor: selected ? palette.accentSelected : palette.surfaceSubtle,
                          borderColor: selected ? palette.accentBorder : palette.layoutBorder,
                        },
                      ]}
                    >
                      <View style={[styles.healthDot, { backgroundColor: dotColor }]} />
                      <View style={styles.rowMain}>
                        <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                          {conn.address}
                        </Text>
                        <View style={styles.metaRow}>
                          <View
                            style={[
                              styles.protoBadge,
                              { backgroundColor: palette.card, borderColor: palette.layoutBorder },
                            ]}
                          >
                            <Text style={[styles.protoText, { color: palette.accentInk }]}>
                              {protocolLabel(conn.provider)}
                            </Text>
                          </View>
                          <Text style={[styles.statusText, { color: palette.muted }]}>
                            {connectionStatusLabel(conn.status, conn.enabled)}
                          </Text>
                        </View>
                      </View>
                      {selected ? <AppIcon name="check" size={18} color={palette.accent} /> : null}
                    </Pressable>
                  );
                })}
              </View>
            )}

            <View style={[styles.divider, { backgroundColor: palette.layoutBorder }]} />

            <Text style={[styles.sectionLabel, { color: palette.muted }]}>文件夹</Text>
            {sortedFolders.length === 0 ? (
              <View
                style={[
                  styles.emptyBox,
                  { backgroundColor: palette.surfaceSubtle, borderColor: palette.layoutBorder },
                ]}
              >
                <Text style={[styles.emptyText, { color: palette.muted }]}>
                  {connections.length === 0 ? "连接邮箱后展示文件夹" : "当前连接暂无可读取文件夹"}
                </Text>
              </View>
            ) : (
              <View style={styles.sectionList}>
                {sortedFolders.map((box) => {
                  const active = box.id === activeMailboxId;
                  return (
                    <Pressable
                      key={box.id}
                      accessibilityRole="button"
                      onPress={() => {
                        onSelectFolder(box.id);
                        onClose();
                      }}
                      style={[
                        styles.folderRow,
                        {
                          backgroundColor: active ? palette.accentSelected : palette.surfaceSubtle,
                          borderColor: active ? palette.accentBorder : palette.layoutBorder,
                        },
                      ]}
                    >
                      <AppIcon
                        name={folderIconName(box.folderRole)}
                        size={17}
                        color={active ? palette.accent : palette.muted}
                      />
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.folderTitle,
                          { color: active ? palette.accentInk : palette.ink },
                        ]}
                      >
                        {resolveFolderLabel(box)}
                      </Text>
                      {active ? <AppIcon name="check" size={17} color={palette.accent} /> : null}
                    </Pressable>
                  );
                })}
              </View>
            )}
          </ScrollView>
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
    paddingHorizontal: 16,
    paddingTop: 8,
    maxHeight: "78%",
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
  sheetHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    marginTop: 4,
    marginBottom: 12,
  },
  sheetTitle: {
    fontSize: 18,
    fontWeight: "800",
  },
  manageBtn: {
    minHeight: 36,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  manageBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  scrollBody: {
    paddingBottom: 12,
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: "700",
    marginBottom: 2,
  },
  sectionList: {
    gap: 8,
  },
  rowCard: {
    minHeight: 54,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  healthDot: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
  },
  rowMain: {
    flex: 1,
    gap: 4,
  },
  rowTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  protoBadge: {
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 7,
    paddingVertical: 1,
  },
  protoText: {
    fontSize: 11,
    fontWeight: "700",
  },
  statusText: {
    fontSize: 11,
    fontWeight: "600",
  },
  divider: {
    height: 1,
    marginVertical: 8,
  },
  folderRow: {
    minHeight: 46,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  folderTitle: {
    flex: 1,
    fontSize: 14,
    fontWeight: "700",
  },
  emptyBox: {
    borderRadius: RADIUS.md,
    borderWidth: 1,
    padding: 12,
  },
  emptyText: {
    fontSize: 13,
    lineHeight: 19,
  },
});
