import React, { useEffect, useRef } from "react";
import { AppState, type AppStateStatus, Platform } from "react-native";
import { QueryClientProvider } from "@tanstack/react-query";
import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
import { Stack, usePathname, useRouter, type Href } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  registerClockOffsetListener,
  registerSessionExpiredListener,
  resolveValidSessionToken,
} from "@/api/client";
import {
  configureForegroundNotificationHandler,
  hydrateForegroundNotification,
} from "@/push/push-service";
import { extractNotificationData, resolveNotificationRoute } from "@/push/push-utils";
import { MobileSseClient } from "@/push/sse-client";
import { useActiveInstance, useAppStore } from "@/state/app-store";
import { draftDetailQueryKey, purgeSensitiveMemoryCaches, queryClient } from "@/state/query-client";
import { useTheme } from "@/theme/tokens";

const BACKGROUND_PURGE_THRESHOLD_MS = 60_000;

function parseDeepLink(rawUrl: string):
  | { kind: "pair"; rawUrl: string }
  | { kind: "gate"; draftId: string }
  | { kind: "oauth"; status: string }
  | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "nxinbox:") return null;
    if (parsed.hostname === "pair") {
      return { kind: "pair", rawUrl };
    }
    if (parsed.hostname === "gate") {
      const draftId = decodeURIComponent(parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "");
      if (draftId) return { kind: "gate", draftId };
    }
    if (parsed.hostname === "oauth-complete") {
      return { kind: "oauth", status: parsed.searchParams.get("oauth") ?? "unknown" };
    }
    return null;
  } catch {
    return null;
  }
}

function RootNavigator() {
  const palette = useTheme();
  const router = useRouter();
  const pathname = usePathname();
  const hydrate = useAppStore((s) => s.hydrate);
  const hydrated = useAppStore((s) => s.hydrated);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const activeInstance = useActiveInstance();
  const sessionExpiredInstanceId = useAppStore((s) => s.sessionExpiredInstanceId);
  const clearSessionExpired = useAppStore((s) => s.clearSessionExpired);

  const backgroundAtRef = useRef<number | null>(null);
  const pendingDeepLinkRef = useRef<string | null>(null);
  const pendingNotificationRouteRef = useRef<string | null>(null);
  const handledNotificationIdsRef = useRef<Set<string>>(new Set());
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  useEffect(() => {
    configureForegroundNotificationHandler();
    const receivedSub = Notifications.addNotificationReceivedListener((notification) => {
      const state = useAppStore.getState();
      const instance =
        state.instances.find((item) => item.id === state.activeInstanceId) ?? null;
      void hydrateForegroundNotification(notification, {
        instance,
        zeroBodyOnly: state.zeroBodyOnly,
      });
    });
    return () => receivedSub.remove();
  }, []);

  useEffect(() => {
    if (!hydrated || !activeInstance) {
      useAppStore.getState().setSseStatus("offline");
      return;
    }

    const sseClient = new MobileSseClient({
      baseUrl: activeInstance.baseUrl,
      getSessionToken: () => resolveValidSessionToken(activeInstance),
      onStatusChange: (status) => {
        useAppStore.getState().setSseStatus(status);
      },
      onUnauthorized: () => {
        purgeSensitiveMemoryCaches();
        useAppStore.getState().markSessionExpired(activeInstance.id);
      },
      onEvent: (frame) => {
        let parsed: Record<string, unknown> = {};
        if (frame.data) {
          try {
            const raw: unknown = JSON.parse(frame.data);
            if (raw && typeof raw === "object" && !Array.isArray(raw)) {
              parsed = raw as Record<string, unknown>;
            }
          } catch {
          }
        }
        const eventName =
          frame.event === "message" && typeof parsed.event === "string"
            ? parsed.event
            : frame.event;
        const resourceId = typeof parsed.resourceId === "string" ? parsed.resourceId : "";

        if (
          eventName === "draft.prepared" ||
          eventName === "approval.requested" ||
          eventName === "draft.expiring"
        ) {
          void queryClient.invalidateQueries({ queryKey: ["gate-queue", activeInstance.id] });
          void queryClient.invalidateQueries({ queryKey: ["gate", activeInstance.id] });
          if (resourceId) {
            void queryClient.invalidateQueries({
              queryKey: draftDetailQueryKey(activeInstance.id, resourceId),
            });
          }
          return;
        }

        if (eventName === "mail.received") {
          void queryClient.invalidateQueries({ queryKey: ["inbox-headers", activeInstance.id] });
          void queryClient.invalidateQueries({ queryKey: ["inbox", activeInstance.id] });
        }
      },
    });

    sseClient.start();
    return () => {
      sseClient.stop();
      useAppStore.getState().setSseStatus("offline");
    };
  }, [hydrated, activeInstance]);

  useEffect(() => {
    registerSessionExpiredListener((instanceId) => {
      purgeSensitiveMemoryCaches();
      useAppStore.getState().markSessionExpired(instanceId);
    });
    registerClockOffsetListener((offsetMs) => {
      const activeId = useAppStore.getState().activeInstanceId;
      if (activeId) {
        useAppStore.getState().setClockOffset(activeId, offsetMs);
      }
    });
    return () => {
      registerSessionExpiredListener(null);
      registerClockOffsetListener(null);
    };
  }, []);

  useEffect(() => {
    const handleAppState = (nextState: AppStateStatus) => {
      if (nextState === "background" || nextState === "inactive") {
        if (backgroundAtRef.current === null) {
          backgroundAtRef.current = Date.now();
        }
      } else if (nextState === "active") {
        const bgAt = backgroundAtRef.current;
        backgroundAtRef.current = null;
        if (bgAt !== null && Date.now() - bgAt > BACKGROUND_PURGE_THRESHOLD_MS) {
          // Enforce privacy contract: purge draft snapshots, compose handoff, and message bodies after >60s background.
          purgeSensitiveMemoryCaches();
          useAppStore.getState().setComposeHandoff(null);
          void queryClient.invalidateQueries({ queryKey: ["gate-queue"] });
        }
      }
    };
    const sub = AppState.addEventListener("change", handleAppState);
    return () => sub.remove();
  }, []);

  useEffect(() => {
    const routeDeepLink = (rawUrl: string) => {
      const parsed = parseDeepLink(rawUrl);
      if (!parsed) return;
      const state = useAppStore.getState();
      if (!state.hydrated) {
        pendingDeepLinkRef.current = rawUrl;
        return;
      }
      if (parsed.kind === "pair") {
        router.push({
          pathname: "/(auth)/login",
          params: { pairUrl: parsed.rawUrl },
        });
        return;
      }
      if (parsed.kind === "gate") {
        if (!state.activeInstanceId) {
          router.replace("/(auth)/login");
          return;
        }
        router.push({
          pathname: "/gate/[draftId]",
          params: { draftId: parsed.draftId },
        });
        return;
      }
      if (parsed.kind === "oauth") {
        if (state.activeInstanceId && pathnameRef.current !== "/mailboxes") {
          router.push("/mailboxes");
        }
      }
    };

    void Linking.getInitialURL().then((url) => {
      if (url) routeDeepLink(url);
    });

    const subscription = Linking.addEventListener("url", ({ url }) => {
      routeDeepLink(url);
    });
    return () => subscription.remove();
  }, [router]);

  useEffect(() => {
    const handleNotificationResponse = (response: Notifications.NotificationResponse) => {
      const reqId = response.notification.request.identifier;
      if (reqId && handledNotificationIdsRef.current.has(reqId)) {
        return;
      }
      const data = extractNotificationData(response);
      const route = resolveNotificationRoute(data);
      if (!route) return;
      if (reqId) {
        handledNotificationIdsRef.current.add(reqId);
      }
      void Notifications.clearLastNotificationResponseAsync().catch(() => undefined);

      const state = useAppStore.getState();
      if (!state.hydrated) {
        pendingNotificationRouteRef.current = route;
        return;
      }
      if (!state.activeInstanceId) {
        router.replace("/(auth)/login");
        return;
      }
      router.push(route as Href);
    };

    void Notifications.getLastNotificationResponseAsync()
      .then((lastResponse) => {
        if (lastResponse) {
          handleNotificationResponse(lastResponse);
        }
      })
      .catch(() => undefined);

    const responseSub = Notifications.addNotificationResponseReceivedListener(
      handleNotificationResponse,
    );
    return () => responseSub.remove();
  }, [router]);

  useEffect(() => {
    if (!hydrated) return;
    if (pendingDeepLinkRef.current) {
      const queued = pendingDeepLinkRef.current;
      pendingDeepLinkRef.current = null;
      const parsed = parseDeepLink(queued);
      if (parsed) {
        if (parsed.kind === "pair") {
          router.push({ pathname: "/(auth)/login", params: { pairUrl: parsed.rawUrl } });
        } else if (parsed.kind === "gate" && activeInstanceId) {
          router.push({ pathname: "/gate/[draftId]", params: { draftId: parsed.draftId } });
        }
      }
    }
    if (pendingNotificationRouteRef.current) {
      const queuedRoute = pendingNotificationRouteRef.current;
      pendingNotificationRouteRef.current = null;
      if (activeInstanceId) {
        router.push(queuedRoute as Href);
      } else {
        router.replace("/(auth)/login");
      }
    }
  }, [hydrated, activeInstanceId, router]);

  useEffect(() => {
    if (!hydrated || !sessionExpiredInstanceId) return;
    clearSessionExpired();
    router.replace({
      pathname: "/(auth)/login",
      params: { reason: "expired" },
    });
  }, [hydrated, sessionExpiredInstanceId, clearSessionExpired, router]);

  return (
    <>
      <StatusBar style={palette.scheme === "dark" ? "light" : "dark"} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: palette.bg },
          animation: Platform.OS === "ios" ? "default" : "fade_from_bottom",
        }}
      >
        <Stack.Screen name="index" />
        <Stack.Screen name="(auth)/login" />
        <Stack.Screen name="(auth)/signup" />
        <Stack.Screen name="(auth)/verify" />
        <Stack.Screen name="(auth)/forgot" />
        <Stack.Screen name="(tabs)" />
        <Stack.Screen
          name="gate/[draftId]"
          options={{
            presentation: "card",
          }}
        />
        <Stack.Screen
          name="mail/[id]"
          options={{
            presentation: "card",
          }}
        />
        <Stack.Screen
          name="search"
          options={{
            presentation: "card",
          }}
        />
        <Stack.Screen
          name="compose"
          options={{
            presentation: "modal",
          }}
        />
        <Stack.Screen
          name="mailboxes"
          options={{
            presentation: "card",
          }}
        />
      </Stack>
    </>
  );
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <RootNavigator />
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
