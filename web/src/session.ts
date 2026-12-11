import { computed, ref } from "vue";
import { clearMailRuntimeCaches } from "./mail-preview";

export type UserRole = "member" | "approver" | "admin";

export const currentUserRole = ref<UserRole | null>(null);
export const isAdmin = computed(() => currentUserRole.value === "admin");

export function setCurrentUserRole(role: unknown) {
  const next =
    role === "admin" || role === "approver" || role === "member" ? role : null;
  if (next === null && currentUserRole.value !== null) {
    clearMailRuntimeCaches();
  }
  currentUserRole.value = next;
}
