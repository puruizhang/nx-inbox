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
import { purgeCachedAttachments } from "@/mail/mail-utils";
import type { ThemeMode } from "@/theme/tokens";
import {
  DEFAULT_PUSH_EVENTS,
  DEFAULT_QUIET_HOURS,
  resolveInstancePushPreferences,
  scopedPushPrefKey,
  type MobilePushEventName,
  type PushMode,
  type PushPrefKey,
  type PushQuietHoursConfig,
} from "@/push/push-utils";
import type { SseConnectionStatus } from "@/push/sse-client";
import { draftGateReducer } from "./gate-machine";
import { purgeInstanceQueries, purgeSensitiveMemoryCaches } from "./query-client";
import { performInstanceSessionCleanup } from "./session-cleanup";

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

const expiringInstanceLocks = new Map<InstanceId, Promise<void>>();

async function persistScopedPushPreference(
  instanceId: InstanceId | null,
  key: PushPrefKey,
  value: string,
): Promise<void> {
  await setPreference(instanceId ? scopedPushPrefKey(key, instanceId) : key, value);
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
  sessionExpiredNotice: string | null;
  lastExpiredServerUrl: string | null;
  lastExpiredAllowInsecureLan: boolean;

  hydrate: () => Promise<void>;
  registerAuthenticatedInstance: (input: RegisterInstanceInput) => Promise<ServerInstanceRecord>;
  switchInstance: (instanceId: InstanceId) => Promise<void>;
  logoutInstance: (instanceId: InstanceId) => Promise<void>;
  expireInstanceSession: (instanceId: InstanceId) => Promise<void>;
  updateInstanceSession: (instanceId: InstanceId, sessionId: SessionId, tokenExpiresAt: number) => void;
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
  clearSessionExpiredNotice: () => void;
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
  sessionExpiredNotice: null,
  lastExpiredServerUrl: null,
  lastExpiredAllowInsecureLan: false,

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

    const pushResolved = resolveInstancePushPreferences(prefs, active);
    if (active && (pushResolved.migratedEntries.length > 0 || pushResolved.legacyKeysToClear.length > 0)) {
      for (const entry of pushResolved.migratedEntries) {
        await setPreference(entry.key, entry.value);
      }
      for (const legacyKey of pushResolved.legacyKeysToClear) {
        await setPreference(legacyKey, null);
      }
    }

    set({
      hydrated: true,
      instances: validInstances,
      activeInstanceId: active,
      themeMode,
      biometricGateEnabled,
      zeroBodyOnly: pushResolved.values.zeroBodyOnly,
      pushChannel: pushResolved.values.pushChannel,
      unifiedPushEndpoint: pushResolved.values.unifiedPushEndpoint,
      pushEvents: pushResolved.values.pushEvents,
      quietHours: pushResolved.values.quietHours,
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
    purgeSensitiveMemoryCaches();

    const [instances, prefs] = await Promise.all([listInstances(), getAllPreferences()]);
    const pushResolved = resolveInstancePushPreferences(prefs, id);
    set({
      instances,
      activeInstanceId: id,
      zeroBodyOnly: pushResolved.values.zeroBodyOnly,
      pushChannel: pushResolved.values.pushChannel,
      unifiedPushEndpoint: pushResolved.values.unifiedPushEndpoint,
      pushEvents: pushResolved.values.pushEvents,
      quietHours: pushResolved.values.quietHours,
      selectedConnectionId: null,
      selectedMailboxId: null,
      composeHandoff: null,
      sessionExpiredInstanceId: null,
      sessionExpiredNotice: null,
      lastExpiredServerUrl: null,
      lastExpiredAllowInsecureLan: false,
    });
    return record;
  },

  async switchInstance(instanceId) {
    const target = get().instances.find((item) => item.id === instanceId);
    if (!target) return;
    purgeSensitiveMemoryCaches();
    await setPreference("activeInstanceId", instanceId);
    const prefs = await getAllPreferences();
    const pushResolved = resolveInstancePushPreferences(prefs, instanceId);
    set({
      activeInstanceId: instanceId,
      zeroBodyOnly: pushResolved.values.zeroBodyOnly,
      pushChannel: pushResolved.values.pushChannel,
      unifiedPushEndpoint: pushResolved.values.unifiedPushEndpoint,
      pushEvents: pushResolved.values.pushEvents,
      quietHours: pushResolved.values.quietHours,
      selectedConnectionId: null,
      selectedMailboxId: null,
      composeHandoff: null,
      sessionExpiredInstanceId: null,
    });
  },

  async logoutInstance(instanceId) {
    const result = await performInstanceSessionCleanup(
      instanceId,
      {
        instances: get().instances,
        activeInstanceId: get().activeInstanceId,
        clockOffsetByInstance: get().clockOffsetByInstance,
        currentSessionExpiredInstanceId: get().sessionExpiredInstanceId,
        revokeRemoteLogout: (id) => mobileAuthApi.logout(id),
        deleteSessionToken,
        deleteInstanceCascade,
        purgeSensitiveMemoryCaches,
        purgeInstanceQueries,
        purgeCachedAttachments,
        listInstances,
        getAllPreferences,
        setActiveInstancePreference: (nextId) => setPreference("activeInstanceId", nextId),
      },
      "logout",
    );

    set({
      instances: result.instances,
      activeInstanceId: result.activeInstanceId,
      ...(result.pushPreferences ?? {}),
      selectedConnectionId: null,
      selectedMailboxId: null,
      composeHandoff: null,
      clockOffsetByInstance: result.clockOffsetByInstance,
      sessionExpiredInstanceId: result.sessionExpiredInstanceId,
    });
  },

  async expireInstanceSession(instanceId) {
    const existingLock = expiringInstanceLocks.get(instanceId);
    if (existingLock) {
      await existingLock;
      return;
    }

    const task = (async () => {
      const result = await performInstanceSessionCleanup(
        instanceId,
        {
          instances: get().instances,
          activeInstanceId: get().activeInstanceId,
          clockOffsetByInstance: get().clockOffsetByInstance,
          currentSessionExpiredInstanceId: get().sessionExpiredInstanceId,
          deleteSessionToken,
          deleteInstanceCascade,
          purgeSensitiveMemoryCaches,
          purgeInstanceQueries,
          purgeCachedAttachments,
          listInstances,
          getAllPreferences,
          setActiveInstancePreference: (nextId) => setPreference("activeInstanceId", nextId),
        },
        "expired",
      );

      set({
        instances: result.instances,
        activeInstanceId: result.activeInstanceId,
        ...(result.pushPreferences ?? {}),
        selectedConnectionId: null,
        selectedMailboxId: null,
        composeHandoff: null,
        clockOffsetByInstance: result.clockOffsetByInstance,
        sessionExpiredInstanceId: result.sessionExpiredInstanceId,
        ...(result.sessionExpiredNotice !== undefined
          ? { sessionExpiredNotice: result.sessionExpiredNotice }
          : {}),
        ...(result.lastExpiredServerUrl !== undefined
          ? { lastExpiredServerUrl: result.lastExpiredServerUrl }
          : {}),
        ...(result.lastExpiredAllowInsecureLan !== undefined
          ? { lastExpiredAllowInsecureLan: result.lastExpiredAllowInsecureLan }
          : {}),
      });
    })().finally(() => {
      if (expiringInstanceLocks.get(instanceId) === task) {
        expiringInstanceLocks.delete(instanceId);
      }
    });

    expiringInstanceLocks.set(instanceId, task);
    await task;
  },

  updateInstanceSession(instanceId, sessionId, tokenExpiresAt) {
    set((state) => ({
      instances: state.instances.map((item) =>
        item.id === instanceId
          ? { ...item, sessionId, tokenExpiresAt, updatedAt: new Date().toISOString() }
          : item,
      ),
    }));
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
    await persistScopedPushPreference(get().activeInstanceId, "zeroBodyOnly", enabled ? "1" : "0");
    set({ zeroBodyOnly: enabled });
  },

  async setPushChannel(channel) {
    await persistScopedPushPreference(get().activeInstanceId, "pushChannel", channel);
    set({ pushChannel: channel });
  },

  async setUnifiedPushEndpoint(endpoint) {
    await persistScopedPushPreference(get().activeInstanceId, "unifiedPushEndpoint", endpoint);
    set({ unifiedPushEndpoint: endpoint });
  },

  async setPushEvents(events) {
    await persistScopedPushPreference(
      get().activeInstanceId,
      "pushEvents",
      JSON.stringify(events),
    );
    set({ pushEvents: events });
  },

  async setQuietHours(quietHours) {
    await persistScopedPushPreference(
      get().activeInstanceId,
      "quietHours",
      JSON.stringify(quietHours),
    );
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
    void get().expireInstanceSession(instanceId);
  },

  clearSessionExpired() {
    set({ sessionExpiredInstanceId: null });
  },

  clearSessionExpiredNotice() {
    set({
      sessionExpiredNotice: null,
      lastExpiredServerUrl: null,
      lastExpiredAllowInsecureLan: false,
    });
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
