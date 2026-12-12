import { onMounted, onUnmounted, ref } from "vue";

export type StoredColorScheme = "light" | "dark" | null;

const STORAGE_KEY = "color-scheme";

function getMetaElement(): HTMLMetaElement | null {
  return document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
}

function readStoredScheme(): StoredColorScheme {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

function getSystemScheme(): "light" | "dark" {
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applySchemeToMeta(stored: StoredColorScheme): void {
  const meta = getMetaElement();
  if (meta) {
    meta.content = stored ?? "light dark";
  }
}

export function useColorScheme() {
  const stored = ref<StoredColorScheme>(readStoredScheme());

  const syncFromStorage = () => {
    stored.value = readStoredScheme();
    applySchemeToMeta(stored.value);
  };

  function toggleColorScheme() {
    const system = getSystemScheme();
    const rendered: "light" | "dark" = stored.value ?? system;
    const target: "light" | "dark" = rendered === "dark" ? "light" : "dark";

    if (target === system) {
      stored.value = null;
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Apply in memory even when storage is unavailable
      }
    } else {
      stored.value = target;
      try {
        localStorage.setItem(STORAGE_KEY, target);
      } catch {
        // Apply in memory even when storage is unavailable
      }
    }
    applySchemeToMeta(stored.value);
  }

  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key === STORAGE_KEY) {
      syncFromStorage();
    }
  }

  onMounted(() => {
    applySchemeToMeta(stored.value);
    window.addEventListener("storage", onStorage);
  });

  onUnmounted(() => {
    window.removeEventListener("storage", onStorage);
  });

  return {
    stored,
    toggleColorScheme,
  };
}
