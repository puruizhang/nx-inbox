import { useReducer } from "react";
import { create } from "zustand";
import type {
  DraftGateState,
  InstanceId,
  MailboxId,
  MemberRole,
  SessionId,
} from "@contract/index";
import { mobileAuthApi } from "@/api/client";
import { deleteSessionToken, getSessionToken, setSessionToken } from "@/auth/secure-store";
import {
  deleteInstanceCascade,
  getAllPreferences,
  listInstances,
  setPreference,
  upsertInstance,
  type ServerInstanceRecord,
} from "@/db/sqlite";
import type { ThemeMode } from "@/theme/tokens";
import {
  DEFAULT_PUSH_EVENTS,
  DEFAULT_QUIET_HOURS,
  parsePushEventsJson,
  parseQuietHoursJson,
  type MobilePushEventName,
  type PushMode,
  type PushQuietHoursConfig,
} from "@/push/push-utils";
import type { SseConnectionStatus } from "@/push/sse-client";
import { draftGateReducer } from "./gate-machine";

export type PushChannel = PushMode;

export interface ComposeForwardAttachmentRef {
  index?: number;
  name: string;
  contentType: string;
  size: number;
  downloadable?: boolean;
  scan?: { status: string; engine?: string; signature?: string };
}

export interface ComposeDraftHandoff {
  mode: "reply" | "forward";
  mailboxId: MailboxId;
  replyToMessageId?: string;
  sourceMessageId?: string;
  to?: string[];
  subject: string;
  quoteText: string;
  attachments?: ComposeForwardAttachmentRef[];
}

function hashInstanceKey(input: string): string {
  // Deterministic 64-bit FNV-1a double pass (zero node:crypto dependency on Hermes).
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `inst_${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function buildInstanceId(baseUrl: string, userEmail: string): InstanceId {
  return hashInstanceKey(`${baseUrl.toLowerCase()}::${userEmail.trim().toLowerCase()}`) as InstanceId;
}

export interface RegisterInstanceInput {
  label?: string;
  baseUrl: string;
  publicBase: string;
  serverVersion: string;
  userEmail: string;
  role: MemberRole;
  sessionId: SessionId;
  sessionToken: string;
  tokenExpiresAt: number;
  allowInsecureLan: boolean;
}

interface AppStoreState {
  hydrated: boolean;
  instances: ServerInstanceRecord[];
  activeInstanceId: InstanceId | null;
  themeMode: ThemeMode;
  biometricGateEnabled: boolean;
  zeroBodyOnly: boolean;
  pushChannel: PushChannel;
  unifiedPushEndpoint: string;
  pushEvents: MobilePushEventName[];
  quietHours: PushQuietHoursConfig;
  sseStatus: SseConnectionStatus;
  selectedConnectionId: string | null;
  selectedMailboxId: MailboxId | null;
  composeHandoff: ComposeDraftHandoff | null;
  clockOffsetByInstance: Record<string, number>;
  sessionExpiredInstanceId: InstanceId | null;

  hydrate: () => Promise<void>;
  registerAuthenticatedInstance: (input: RegisterInstanceInput) => Promise<ServerInstanceRecord>;
  switchInstance: (instanceId: InstanceId) => Promise<void>;
  logoutInstance: (instanceId: InstanceId) => Promise<void>;
  setThemeMode: (mode: ThemeMode) => Promise<void>;
  setBiometricGateEnabled: (enabled: boolean) => Promise<void>;
  setZeroBodyOnly: (enabled: boolean) => Promise<void>;
  setPushChannel: (channel: PushChannel) => Promise<void>;
  setUnifiedPushEndpoint: (endpoint: string) => Promise<void>;
  setPushEvents: (events: MobilePushEventName[]) => Promise<void>;
  setQuietHours: (quietHours: PushQuietHoursConfig) => Promise<void>;
  setSseStatus: (status: SseConnectionStatus) => void;
  setSelectedConnectionId: (connectionId: string | null) => void;
  setSelectedMailboxId: (mailboxId: MailboxId | null) => void;
  selectMailboxFolder: (connectionId: string | null, mailboxId: MailboxId | null) => void;
  setComposeHandoff: (handoff: ComposeDraftHandoff | null) => void;
  consumeComposeHandoff: () => ComposeDraftHandoff | null;
  setClockOffset: (instanceId: InstanceId, offsetMs: number) => void;
  markSessionExpired: (instanceId: InstanceId) => void;
  clearSessionExpired: () => void;
}

export const useAppStore = create<AppStoreState>((set, get) => ({
  hydrated: false,
  instances: [],
  activeInstanceId: null,
  themeMode: "system",
  biometricGateEnabled: true,
  zeroBodyOnly: true,
  pushChannel: "relay",
  unifiedPushEndpoint: "",
  pushEvents: [...DEFAULT_PUSH_EVENTS],
  quietHours: { ...DEFAULT_QUIET_HOURS },
  sseStatus: "offline",
  selectedConnectionId: null,
  selectedMailboxId: null,
  composeHandoff: null,
  clockOffsetByInstance: {},
  sessionExpiredInstanceId: null,

  async hydrate() {
    const [instances, prefs] = await Promise.all([listInstances(), getAllPreferences()]);
    // Filter out any orphaned instances whose Keychain token was wiped by OS backup/reinstall.
    const validInstances: ServerInstanceRecord[] = [];
    for (const inst of instances) {
      const token = await getSessionToken(inst.id);
      if (token) {
        validInstances.push(inst);
      } else {
        await deleteInstanceCascade(inst.id);
      }
    }

    const savedActive = prefs.activeInstanceId as InstanceId | undefined;
    const active =
      validInstances.find((i) => i.id === savedActive)?.id ?? validInstances[0]?.id ?? null;

    const themePref = prefs.themeMode;
    const themeMode: ThemeMode =
      themePref === "light" || themePref === "dark" || themePref === "system" ? themePref : "system";
    const biometricGateEnabled = prefs.biometricGateEnabled !== "0";
    const zeroBodyOnly = prefs.zeroBodyOnly !== "0";
    const pushPref = prefs.pushChannel;
    const pushChannel: PushChannel =
      pushPref === "unifiedpush"
        ? "unifiedpush"
        : pushPref === "sse_only" || pushPref === "foreground_sse"
          ? "sse_only"
          : "relay";
    const unifiedPushEndpoint = prefs.unifiedPushEndpoint ?? "";
    const pushEvents = parsePushEventsJson(prefs.pushEvents);
    const quietHours = parseQuietHoursJson(prefs.quietHours);

    set({
      hydrated: true,
      instances: validInstances,
      activeInstanceId: active,
      themeMode,
      biometricGateEnabled,
      zeroBodyOnly,
      pushChannel,
      unifiedPushEndpoint,
      pushEvents,
      quietHours,
    });
  },

  async registerAuthenticatedInstance(input) {
    const id = buildInstanceId(input.baseUrl, input.userEmail);
    const parsed = new URL(input.baseUrl);
    const defaultLabel =
      input.publicBase && input.publicBase !== "/"
        ? `${parsed.host}${input.publicBase}`
        : parsed.host;
    const nowIso = new Date().toISOString();
    const record: ServerInstanceRecord = {
      id,
      label: input.label?.trim() || defaultLabel,
      baseUrl: input.baseUrl,
      publicBase: input.publicBase,
      serverVersion: input.serverVersion,
      userEmail: input.userEmail,
      role: input.role,
      sessionId: input.sessionId,
      tokenExpiresAt: input.tokenExpiresAt,
      allowInsecureLan: input.allowInsecureLan,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Token goes exclusively to SecureStore; metadata goes to SQLite.
    await setSessionToken(id, input.sessionToken);
    await upsertInstance(record);
    await setPreference("activeInstanceId", id);

    const instances = await listInstances();
    set({
      instances,
      activeInstanceId: id,
      selectedConnectionId: null,
      selectedMailboxId: null,
      composeHandoff: null,
      sessionExpiredInstanceId: null,
    });
    return record;
  },

  async switchInstance(instanceId) {
    const target = get().instances.find((item) => item.id === instanceId);
    if (!target) return;
    await setPreference("activeInstanceId", instanceId);
    set({
      activeInstanceId: instanceId,
      selectedConnectionId: null,
      selectedMailboxId: null,
      composeHandoff: null,
      sessionExpiredInstanceId: null,
    });
  },

  async logoutInstance(instanceId) {
    await mobileAuthApi.logout(instanceId);
    await deleteSessionToken(instanceId);
    await deleteInstanceCascade(instanceId);

    const instances = await listInstances();
    const currentActive = get().activeInstanceId;
    const nextActive =
      currentActive === instanceId ? (instances[0]?.id ?? null) : currentActive;
    await setPreference("activeInstanceId", nextActive);

    set((state) => {
      const nextOffsets = { ...state.clockOffsetByInstance };
      delete nextOffsets[instanceId];
      return {
        instances,
        activeInstanceId: nextActive,
        selectedConnectionId: null,
        selectedMailboxId: null,
        composeHandoff: null,
        clockOffsetByInstance: nextOffsets,
        sessionExpiredInstanceId:
          state.sessionExpiredInstanceId === instanceId ? null : state.sessionExpiredInstanceId,
      };
    });
  },

  async setThemeMode(mode) {
    await setPreference("themeMode", mode);
    set({ themeMode: mode });
  },

  async setBiometricGateEnabled(enabled) {
    await setPreference("biometricGateEnabled", enabled ? "1" : "0");
    set({ biometricGateEnabled: enabled });
  },

  async setZeroBodyOnly(enabled) {
    await setPreference("zeroBodyOnly", enabled ? "1" : "0");
    set({ zeroBodyOnly: enabled });
  },

  async setPushChannel(channel) {
    await setPreference("pushChannel", channel);
    set({ pushChannel: channel });
  },

  async setUnifiedPushEndpoint(endpoint) {
    await setPreference("unifiedPushEndpoint", endpoint);
    set({ unifiedPushEndpoint: endpoint });
  },

  async setPushEvents(events) {
    await setPreference("pushEvents", JSON.stringify(events));
    set({ pushEvents: events });
  },

  async setQuietHours(quietHours) {
    await setPreference("quietHours", JSON.stringify(quietHours));
    set({ quietHours });
  },

  setSseStatus(status) {
    set({ sseStatus: status });
  },

  setSelectedConnectionId(connectionId) {
    set({ selectedConnectionId: connectionId, selectedMailboxId: null });
  },

  setSelectedMailboxId(mailboxId) {
    set({ selectedMailboxId: mailboxId });
  },

  selectMailboxFolder(connectionId, mailboxId) {
    set({ selectedConnectionId: connectionId, selectedMailboxId: mailboxId });
  },

  setComposeHandoff(handoff) {
    set({ composeHandoff: handoff });
  },

  consumeComposeHandoff() {
    const current = get().composeHandoff;
    if (current) {
      set({ composeHandoff: null });
    }
    return current;
  },

  setClockOffset(instanceId, offsetMs) {
    set((state) => ({
      clockOffsetByInstance: {
        ...state.clockOffsetByInstance,
        [instanceId]: offsetMs,
      },
    }));
  },

  markSessionExpired(instanceId) {
    set((state) => ({
      composeHandoff: null,
      sessionExpiredInstanceId:
        state.activeInstanceId === instanceId ? instanceId : state.sessionExpiredInstanceId,
    }));
  },

  clearSessionExpired() {
    set({ sessionExpiredInstanceId: null });
  },
}));

export function useActiveInstance(): ServerInstanceRecord | null {
  const instances = useAppStore((s) => s.instances);
  const activeId = useAppStore((s) => s.activeInstanceId);
  return instances.find((item) => item.id === activeId) ?? null;
}

const INITIAL_GATE_STATE: DraftGateState = { kind: "loading" };

export function useDraftGateMachine() {
  return useReducer(draftGateReducer, INITIAL_GATE_STATE);
}
