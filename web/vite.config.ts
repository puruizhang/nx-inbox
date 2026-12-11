import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

const configuredBase =
  process.env.VITE_BASE ??
  process.env.NX_INBOX_PUBLIC_BASE ??
  "/nx-inbox/";
const baseName = configuredBase.replace(/^\/+|\/+$/g, "");
const base = baseName ? `/${baseName}/` : "/";
const basePrefix = base.replace(/\/$/, "");
const backend = "http://127.0.0.1:8000";
const stripBase = (path: string) => path.slice(basePrefix.length) || "/";

export default defineConfig({
  base,
  plugins: [vue()],
  server: {
    proxy: {
      [`${basePrefix}/api`]: {
        target: backend,
        rewrite: stripBase,
      },
      [`${basePrefix}/health`]: {
        target: backend,
        rewrite: stripBase,
      },
      [`${basePrefix}/mcp`]: {
        target: backend,
        rewrite: stripBase,
      },
      "/api": backend,
      "/health": backend,
      "/mcp": backend,
    },
  },
});
