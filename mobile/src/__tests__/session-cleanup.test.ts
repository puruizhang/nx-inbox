import test from "node:test";
import assert from "node:assert/strict";
import type { InstanceId, SessionId } from "@contract/index";
import type { ServerInstanceRecord } from "../db/sqlite.ts";
import { performInstanceSessionCleanup } from "../state/session-cleanup.ts";

function makeInstance(id: string, baseUrl: string, allowInsecureLan = false): ServerInstanceRecord {
  return {
    id: id as InstanceId,
    label: baseUrl.replace(/^https?:\/\//, ""),
    baseUrl,
    publicBase: "/",
    serverVersion: "0.9.1",
    userEmail: "user@example.com",
    role: "member",
    sessionId: "ses_1" as SessionId,
    tokenExpiresAt: Date.now() + 60_000,
    allowInsecureLan,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  };
}

test("performInstanceSessionCleanup wipes Keychain, SQLite, memory/attachment caches on 401 for sole active instance", async () => {
  const instA = makeInstance("inst_a", "http://192.168.1.10:3000", true);
  let remaining: ServerInstanceRecord[] = [instA];
  const calls: string[] = [];
  let savedActivePref: InstanceId | null = instA.id;

  const result = await performInstanceSessionCleanup(
    instA.id,
    {
      instances: remaining,
      activeInstanceId: instA.id,
      clockOffsetByInstance: { [instA.id]: 1500 },
      currentSessionExpiredInstanceId: null,
      revokeRemoteLogout: async () => {
        calls.push("remoteLogout");
      },
      deleteSessionToken: async (id) => {
        calls.push(`deleteToken:${id}`);
      },
      deleteInstanceCascade: async (id) => {
        calls.push(`deleteCascade:${id}`);
        remaining = remaining.filter((i) => i.id !== id);
      },
      purgeSensitiveMemoryCaches: () => {
        calls.push("purgeMem");
      },
      purgeInstanceQueries: (id) => {
        calls.push(`purgeQueries:${id}`);
      },
      purgeCachedAttachments: async () => {
        calls.push("purgeAtt");
        return 2;
      },
      listInstances: async () => remaining,
      getAllPreferences: async () => ({}),
      setActiveInstancePreference: async (nextId) => {
        savedActivePref = nextId;
      },
    },
    "expired",
  );

  assert.deepEqual(calls, [
    "deleteToken:inst_a",
    "deleteCascade:inst_a",
    "purgeMem",
    "purgeQueries:inst_a",
    "purgeAtt",
  ]);
  assert.equal(savedActivePref, null);
  assert.equal(result.instances.length, 0);
  assert.equal(result.activeInstanceId, null);
  assert.equal(result.sessionExpiredInstanceId, instA.id);
  assert.equal(result.lastExpiredServerUrl, "http://192.168.1.10:3000");
  assert.equal(result.lastExpiredAllowInsecureLan, true);
  assert.match(result.sessionExpiredNotice ?? "", /失效/);
  assert.deepEqual(result.clockOffsetByInstance, {});
});

test("performInstanceSessionCleanup switches to remaining instance and reloads its scoped push preferences", async () => {
  const instA = makeInstance("inst_a", "https://a.example.com");
  const instB = makeInstance("inst_b", "https://b.example.com");
  let remaining: ServerInstanceRecord[] = [instA, instB];

  const expiredResult = await performInstanceSessionCleanup(
    instA.id,
    {
      instances: remaining,
      activeInstanceId: instA.id,
      clockOffsetByInstance: { [instA.id]: 100, [instB.id]: 200 },
      currentSessionExpiredInstanceId: null,
      deleteSessionToken: async () => {},
      deleteInstanceCascade: async (id) => {
        remaining = remaining.filter((i) => i.id !== id);
      },
      purgeSensitiveMemoryCaches: () => {},
      purgeInstanceQueries: () => {},
      purgeCachedAttachments: async () => 0,
      listInstances: async () => remaining,
      getAllPreferences: async () => ({
        "pushChannel:inst_b": "unifiedpush",
        "unifiedPushEndpoint:inst_b": "https://ntfy.example.com/b",
        "zeroBodyOnly:inst_b": "0",
      }),
      setActiveInstancePreference: async () => {},
    },
    "expired",
  );

  assert.equal(expiredResult.activeInstanceId, instB.id);
  assert.equal(expiredResult.pushPreferences?.pushChannel, "unifiedpush");
  assert.equal(expiredResult.pushPreferences?.unifiedPushEndpoint, "https://ntfy.example.com/b");
  assert.equal(expiredResult.pushPreferences?.zeroBodyOnly, false);
  assert.deepEqual(expiredResult.clockOffsetByInstance, { [instB.id]: 200 });
  assert.equal(expiredResult.sessionExpiredInstanceId, instA.id);
});

test("performInstanceSessionCleanup preserves active instance when background instance expires and revokes remote on logout", async () => {
  const instA = makeInstance("inst_a", "https://a.example.com");
  const instB = makeInstance("inst_b", "https://b.example.com");
  let remaining: ServerInstanceRecord[] = [instA, instB];
  let logoutRevoked = false;

  const bgExpired = await performInstanceSessionCleanup(
    instB.id,
    {
      instances: remaining,
      activeInstanceId: instA.id,
      clockOffsetByInstance: {},
      currentSessionExpiredInstanceId: null,
      deleteSessionToken: async () => {},
      deleteInstanceCascade: async (id) => {
        remaining = remaining.filter((i) => i.id !== id);
      },
      purgeSensitiveMemoryCaches: () => {},
      purgeInstanceQueries: () => {},
      purgeCachedAttachments: async () => 0,
      listInstances: async () => remaining,
      getAllPreferences: async () => ({}),
      setActiveInstancePreference: async () => {},
    },
    "expired",
  );

  assert.equal(bgExpired.activeInstanceId, instA.id);
  assert.equal(bgExpired.sessionExpiredInstanceId, null);
  assert.equal(bgExpired.sessionExpiredNotice, undefined);

  const loggedOut = await performInstanceSessionCleanup(
    instA.id,
    {
      instances: remaining,
      activeInstanceId: instA.id,
      clockOffsetByInstance: {},
      currentSessionExpiredInstanceId: null,
      revokeRemoteLogout: async () => {
        logoutRevoked = true;
      },
      deleteSessionToken: async () => {},
      deleteInstanceCascade: async (id) => {
        remaining = remaining.filter((i) => i.id !== id);
      },
      purgeSensitiveMemoryCaches: () => {},
      purgeInstanceQueries: () => {},
      purgeCachedAttachments: async () => 0,
      listInstances: async () => remaining,
      getAllPreferences: async () => ({}),
      setActiveInstancePreference: async () => {},
    },
    "logout",
  );

  assert.equal(logoutRevoked, true);
  assert.equal(loggedOut.activeInstanceId, null);
  assert.equal(loggedOut.sessionExpiredInstanceId, null);
  assert.equal(loggedOut.sessionExpiredNotice, undefined);
});
