import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import packageJson from "./package.json";

// Component/store tests render against a DOM, so the suite runs under happy-dom.
// The pure-utility tests run fine in the same environment.
export default defineConfig({
  plugins: [react()],
  define: { __FLOWWRIGHT_VERSION__: JSON.stringify(packageJson.version) },
  test: {
    environment: "happy-dom",
    setupFiles: ["./tests/setup.ts"],
    exclude: ["e2e/**", "node_modules/**", "dist/**"],
  },
});
