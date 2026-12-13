import * as SecureStore from "expo-secure-store";
import type { InstanceId } from "@contract/index";

const KEY_PREFIX = "nx.session.";

function tokenKey(instanceId: InstanceId): string {
  const safe = instanceId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${KEY_PREFIX}${safe}`;
}

const STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export async function getSessionToken(instanceId: InstanceId): Promise<string | null> {
  try {
    const token = await SecureStore.getItemAsync(tokenKey(instanceId), STORE_OPTIONS);
    return token && token.startsWith("nxs_") ? token : null;
  } catch {
    return null;
  }
}

export async function setSessionToken(instanceId: InstanceId, token: string): Promise<void> {
  if (!token.startsWith("nxs_")) {
    throw new Error("Mobile session token must start with nxs_");
  }
  await SecureStore.setItemAsync(tokenKey(instanceId), token, STORE_OPTIONS);
}

export async function deleteSessionToken(instanceId: InstanceId): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(tokenKey(instanceId), STORE_OPTIONS);
  } catch {
    // Ignore missing keychain entry on cleanup.
  }
}
