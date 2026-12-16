import type { InstanceId } from "@contract/index";
import type { ServerInstanceRecord } from "@/db/sqlite";
import {
  resolveInstancePushPreferences,
  type InstancePushPreferences,
} from "@/push/push-utils";

export interface SessionCleanupDeps {
  instances: ServerInstanceRecord[];
  activeInstanceId: InstanceId | null;
  clockOffsetByInstance: Record<string, number>;
  currentSessionExpiredInstanceId: InstanceId | null;
  revokeRemoteLogout?: (instanceId: InstanceId) => Promise<void>;
  deleteSessionToken: (instanceId: InstanceId) => Promise<void>;
  deleteInstanceCascade: (instanceId: InstanceId) => Promise<void>;
  purgeSensitiveMemoryCaches: () => void;
  purgeInstanceQueries: (instanceId: InstanceId) => void;
  purgeCachedAttachments: () => Promise<number>;
  listInstances: () => Promise<ServerInstanceRecord[]>;
  getAllPreferences: () => Promise<Record<string, string>>;
  setActiveInstancePreference: (instanceId: InstanceId | null) => Promise<void>;
}

export interface SessionCleanupResult {
  instances: ServerInstanceRecord[];
  activeInstanceId: InstanceId | null;
  pushPreferences: InstancePushPreferences | null;
  clockOffsetByInstance: Record<string, number>;
  sessionExpiredInstanceId: InstanceId | null;
  sessionExpiredNotice?: string | null;
  lastExpiredServerUrl?: string | null;
  lastExpiredAllowInsecureLan?: boolean;
}

export async function performInstanceSessionCleanup(
  instanceId: InstanceId,
  deps: SessionCleanupDeps,
  mode: "expired" | "logout",
): Promise<SessionCleanupResult> {
  const target = deps.instances.find((item) => item.id === instanceId) ?? null;
  const wasActive = deps.activeInstanceId === instanceId;

  if (mode === "logout" && deps.revokeRemoteLogout) {
    await deps.revokeRemoteLogout(instanceId).catch(() => undefined);
  }

  await deps.deleteSessionToken(instanceId);
  await deps.deleteInstanceCascade(instanceId);
  deps.purgeSensitiveMemoryCaches();
  deps.purgeInstanceQueries(instanceId);
  await deps.purgeCachedAttachments().catch(() => 0);

  const remainingInstances = await deps.listInstances();
  const nextActive: InstanceId | null = wasActive
    ? (remainingInstances[0]?.id ?? null)
    : deps.activeInstanceId && remainingInstances.some((i) => i.id === deps.activeInstanceId)
      ? deps.activeInstanceId
      : (remainingInstances[0]?.id ?? null);

  await deps.setActiveInstancePreference(nextActive);

  let pushPreferences: InstancePushPreferences | null = null;
  if (nextActive !== deps.activeInstanceId || nextActive === null) {
    const prefs = await deps.getAllPreferences();
    pushPreferences = resolveInstancePushPreferences(prefs, nextActive).values;
  }

  const nextOffsets = { ...deps.clockOffsetByInstance };
  delete nextOffsets[instanceId];

  const shouldNotifyExpired = mode === "expired" && (wasActive || nextActive === null);
  const expiredNotice = shouldNotifyExpired
    ? target
      ? `实例「${target.label}」登录会话已失效或已被远程吊销，请重新连接。`
      : "当前实例登录会话已失效或已被远程吊销，请重新连接。"
    : undefined;

  return {
    instances: remainingInstances,
    activeInstanceId: nextActive,
    pushPreferences,
    clockOffsetByInstance: nextOffsets,
    sessionExpiredInstanceId: shouldNotifyExpired
      ? instanceId
      : deps.currentSessionExpiredInstanceId === instanceId
        ? null
        : deps.currentSessionExpiredInstanceId,
    ...(shouldNotifyExpired
      ? {
          sessionExpiredNotice: expiredNotice,
          lastExpiredServerUrl: target?.baseUrl ?? null,
          lastExpiredAllowInsecureLan: target?.allowInsecureLan ?? false,
        }
      : {}),
  };
}
