import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import packageJson from "./package.json";
import { fileURLToPath } from "node:url";

// Built to apps/web/dist and served by @flowwright/server-host.
// In dev, `vite` proxies the JSON/SSE API to a locally-running server host.
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  define: { __FLOWWRIGHT_VERSION__: JSON.stringify(packageJson.version) },
  build: { outDir: "dist", emptyOutDir: true, assetsInlineLimit: 0 },
  resolve: {
    alias: mode === "production"
      ? [{ find: "./response-validation", replacement: fileURLToPath(new URL("./src/shared/lib/response-validation.prod.ts", import.meta.url)) }]
      : [],
  },
  server: {
    proxy: {
      "/api": { target: "http://localhost:4317", changeOrigin: true },
    },
  },
}));
