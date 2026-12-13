import { Platform, useColorScheme } from "react-native";
import { useAppStore } from "@/state/app-store";

export type ThemeMode = "system" | "light" | "dark";

export interface ThemePalette {
  scheme: "light" | "dark";
  bg: string;
  card: string;
  surfaceSidebar: string;
  surfaceSubtle: string;
  surfaceMuted: string;
  surfaceElevated: string;
  surfaceTint: string;
  ink: string;
  muted: string;
  uiBorder: string;
  layoutBorder: string;
  disabledBg: string;
  disabledFg: string;
  accent: string;
  accentHover: string;
  accentSelected: string;
  accentInk: string;
  accentBorder: string;
  accentPrimaryFg: string;
  btnSecondaryBg: string;
  btnSecondaryBorder: string;
  btnSecondaryFg: string;
  danger: string;
  dangerBg: string;
  dangerBorder: string;
  btnDangerBg: string;
  btnDangerBorder: string;
  btnDangerFg: string;
  ok: string;
  okBg: string;
  okBorder: string;
  warn: string;
  warnBg: string;
  warnBorder: string;
  info: string;
  infoBg: string;
  infoBorder: string;
  overlay: string;
}

export const LIGHT_PALETTE: ThemePalette = {
  scheme: "light",
  bg: "#f2f6f5",
  card: "#ffffff",
  surfaceSidebar: "#f9fcfb",
  surfaceSubtle: "#f5f9f8",
  surfaceMuted: "#eaf1f0",
  surfaceElevated: "#ffffff",
  surfaceTint: "#f0fdfa",
  ink: "#0c1a1e",
  muted: "#4b5e69",
  uiBorder: "#c5d7d4",
  layoutBorder: "#dce7e5",
  disabledBg: "#e8efef",
  disabledFg: "#74858f",
  accent: "#0f766e",
  accentHover: "#0b5f59",
  accentSelected: "#d9f6f1",
  accentInk: "#0a5852",
  accentBorder: "#7ee3d4",
  accentPrimaryFg: "#ffffff",
  btnSecondaryBg: "#e7f2f0",
  btnSecondaryBorder: "#b8d3ce",
  btnSecondaryFg: "#0d3b3c",
  danger: "#be123c",
  dangerBg: "#fff1f2",
  dangerBorder: "#f3c4cb",
  btnDangerBg: "#ffe4e8",
  btnDangerBorder: "#f5b4c0",
  btnDangerFg: "#9f1239",
  ok: "#059669",
  okBg: "#ecfdf5",
  okBorder: "#a7f3d0",
  warn: "#b45309",
  warnBg: "#fffbeb",
  warnBorder: "#f5d98a",
  info: "#1d4ed8",
  infoBg: "#eff6ff",
  infoBorder: "#bfdbfe",
  overlay: "rgba(12, 26, 30, 0.48)",
};

export const DARK_PALETTE: ThemePalette = {
  scheme: "dark",
  bg: "#0a1114",
  card: "#111b20",
  surfaceSidebar: "#0e171b",
  surfaceSubtle: "#152228",
  surfaceMuted: "#1a2a31",
  surfaceElevated: "#162329",
  surfaceTint: "#112a2b",
  ink: "#e6f0f2",
  muted: "#93a8b1",
  uiBorder: "#283c45",
  layoutBorder: "#1d2e36",
  disabledBg: "#1b272d",
  disabledFg: "#637882",
  accent: "#2dd4bf",
  accentHover: "#5eead4",
  accentSelected: "rgba(45, 212, 191, 0.16)",
  accentInk: "#99f6e4",
  accentBorder: "#1e5b56",
  accentPrimaryFg: "#042f2e",
  btnSecondaryBg: "#17272d",
  btnSecondaryBorder: "#2a434c",
  btnSecondaryFg: "#d2ece8",
  danger: "#fb7185",
  dangerBg: "rgba(190, 18, 60, 0.16)",
  dangerBorder: "rgba(251, 113, 133, 0.32)",
  btnDangerBg: "rgba(244, 63, 94, 0.16)",
  btnDangerBorder: "rgba(251, 113, 133, 0.36)",
  btnDangerFg: "#fda4af",
  ok: "#34d399",
  okBg: "rgba(5, 150, 105, 0.16)",
  okBorder: "rgba(52, 211, 153, 0.32)",
  warn: "#fbbf24",
  warnBg: "rgba(217, 119, 6, 0.14)",
  warnBorder: "rgba(251, 191, 36, 0.34)",
  info: "#93c5fd",
  infoBg: "rgba(59, 130, 246, 0.16)",
  infoBorder: "rgba(96, 165, 250, 0.35)",
  overlay: "rgba(4, 9, 12, 0.72)",
};

export const RADIUS = {
  sm: 10,
  md: 14,
  lg: 16,
  pill: 999,
} as const;

export const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "monospace",
});

export function resolvePalette(mode: ThemeMode, systemScheme: "light" | "dark" | null | undefined): ThemePalette {
  const effective = mode === "system" ? (systemScheme === "dark" ? "dark" : "light") : mode;
  return effective === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
}

export function useTheme(): ThemePalette {
  const themeMode = useAppStore((s) => s.themeMode);
  const systemScheme = useColorScheme();
  return resolvePalette(themeMode, systemScheme);
}
