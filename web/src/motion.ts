import { ref } from "vue";

export const routeLoading = ref(false);

const SPOTLIGHT_SELECTOR = [
  ".prompt-hero-dark",
  ".mcp-flow-viz",
  ".kpi-card",
  ".ai-tip",
  ".guide-panel",
  ".access-card",
  ".policy-block",
  ".manual-flow-step",
  ".manual-card",
  ".empty-connect",
  ".auth-aside",
  ".calendar-card",
  ".thread-card",
  ".attachment-card",
  ".snapshot",
].join(", ");

let initialized = false;

export function initMotionEffects(): void {
  if (initialized || typeof window === "undefined" || typeof document === "undefined") return;
  initialized = true;

  const finePointer = window.matchMedia?.("(hover: hover) and (pointer: fine)");
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");

  let activeTarget: HTMLElement | null = null;
  let pendingX = 0;
  let pendingY = 0;
  let rafId = 0;

  const commit = () => {
    rafId = 0;
    if (!activeTarget) return;
    const rect = activeTarget.getBoundingClientRect();
    activeTarget.style.setProperty("--mx", `${(pendingX - rect.left).toFixed(1)}px`);
    activeTarget.style.setProperty("--my", `${(pendingY - rect.top).toFixed(1)}px`);
  };

  document.addEventListener(
    "pointermove",
    (event) => {
      if (reducedMotion?.matches || (finePointer && !finePointer.matches)) return;
      const node = event.target instanceof Element ? (event.target.closest(SPOTLIGHT_SELECTOR) as HTMLElement | null) : null;
      if (activeTarget && activeTarget !== node) {
        activeTarget.removeAttribute("data-spot-active");
      }
      activeTarget = node;
      if (!activeTarget) return;
      activeTarget.setAttribute("data-spot-active", "1");
      pendingX = event.clientX;
      pendingY = event.clientY;
      if (!rafId) rafId = window.requestAnimationFrame(commit);
    },
    { passive: true },
  );

  document.addEventListener(
    "pointerleave",
    () => {
      if (activeTarget) {
        activeTarget.removeAttribute("data-spot-active");
        activeTarget = null;
      }
    },
    { passive: true },
  );
}
