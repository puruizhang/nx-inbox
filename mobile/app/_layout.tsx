import React, { useEffect, useRef } from "react";
import { AppState, type AppStateStatus, Platform } from "react-native";
import { QueryClientProvider } from "@tanstack/react-query";
import * as Linking from "expo-linking";
import { Stack, usePathname, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  registerClockOffsetListener,
  registerSessionExpiredListener,
} from "@/api/client";
import { useAppStore } from "@/state/app-store";
import { purgeSensitiveMemoryCaches, queryClient } from "@/state/query-client";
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
  const sessionExpiredInstanceId = useAppStore((s) => s.sessionExpiredInstanceId);
  const clearSessionExpired = useAppStore((s) => s.clearSessionExpired);

  const backgroundAtRef = useRef<number | null>(null);
  const pendingDeepLinkRef = useRef<string | null>(null);
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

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
    if (!hydrated || !pendingDeepLinkRef.current) return;
    const queued = pendingDeepLinkRef.current;
    pendingDeepLinkRef.current = null;
    const parsed = parseDeepLink(queued);
    if (!parsed) return;
    if (parsed.kind === "pair") {
      router.push({ pathname: "/(auth)/login", params: { pairUrl: parsed.rawUrl } });
    } else if (parsed.kind === "gate" && activeInstanceId) {
      router.push({ pathname: "/gate/[draftId]", params: { draftId: parsed.draftId } });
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
