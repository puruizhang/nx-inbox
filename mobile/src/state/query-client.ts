import { QueryClient } from "@tanstack/react-query";
import type { DraftId, InstanceId } from "@contract/index";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 15_000,
    },
  },
});

export function draftDetailQueryKey(instanceId: InstanceId | string, draftId: DraftId | string) {
  return ["draft-detail", instanceId, draftId] as const;
}

export function messageDetailQueryKey(instanceId: InstanceId | string, messageId: string) {
  return ["message-detail", instanceId, messageId] as const;
}

export function purgeDraftMemory(instanceId?: InstanceId | string, draftId?: DraftId | string): void {
  if (instanceId && draftId) {
    queryClient.removeQueries({ queryKey: draftDetailQueryKey(instanceId, draftId) });
    return;
  }
  queryClient.removeQueries({ queryKey: ["draft-detail"] });
}

export function purgeSensitiveMemoryCaches(): void {
  queryClient.removeQueries({ queryKey: ["draft-detail"] });
  queryClient.removeQueries({ queryKey: ["message-detail"] });
}

export function purgeInstanceQueries(instanceId: InstanceId): void {
  queryClient.removeQueries({
    predicate: (query) => query.queryKey.includes(instanceId),
  });
}
