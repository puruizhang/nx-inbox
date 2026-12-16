import { createApp } from "vue";
import { createRouter, createWebHistory } from "vue-router";
import App from "./App.vue";
import "./style.css";
import { api, publicUrl } from "./api";
import { routes } from "./routes";
import { setCurrentUserRole } from "./session";
import { initMotionEffects, routeLoading } from "./motion";
import { initFormValidation } from "./form-validation";
import { clearAuthState, getFreshAuthState, rememberAuthState } from "./mail-preview";

const ADMIN_ROUTES = ["/settings/send", "/settings/members", "/admin"];

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes,
});
window.addEventListener("nx-inbox-auth-error", () => clearAuthState());
let routeTimer: number | undefined;
router.beforeEach(async (to) => {
  window.clearTimeout(routeTimer);
  routeLoading.value = true;
  if (["/login", "/signup", "/forgot", "/verify"].includes(to.path)) {
    clearAuthState();
    return true;
  }
  try {
    const cached = to.path === "/" ? null : getFreshAuthState();
    const state =
      cached ??
      (await api<{
        authenticated: boolean;
        user?: { laterConnect: boolean; hasMailboxes: boolean; role?: string } | null;
        enabled: boolean;
      }>("/api/auth/status"));
    if (!state.authenticated) {
      clearAuthState();
      setCurrentUserRole(null);
      return "/login";
    }
    if (!cached) rememberAuthState(state);
    setCurrentUserRole(state.user?.role ?? "member");
    if (ADMIN_ROUTES.includes(to.path) && state.user?.role !== "admin") return "/mail";
    if (to.path === "/") return state.user?.hasMailboxes || state.user?.laterConnect ? "/mail" : "/onboarding/connect";
  } catch {
    clearAuthState();
    setCurrentUserRole(null);
    return "/login";
  }
  return true;
});
router.afterEach(() => {
  window.clearTimeout(routeTimer);
  routeTimer = window.setTimeout(() => {
    routeLoading.value = false;
  }, 240);
});
router.onError((error, to) => {
  routeLoading.value = false;
  const message = error instanceof Error ? error.message : String(error);
  if (/Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(message)) {
    const key = "nx-inbox-chunk-reload";
    if (sessionStorage.getItem(key) !== to.fullPath) {
      sessionStorage.setItem(key, to.fullPath);
      window.location.assign(publicUrl(to.fullPath));
    }
  }
});
initMotionEffects();
initFormValidation();
const app = createApp(App).use(router);
void router.isReady().then(() => app.mount("#app"));
