import { defineConfig } from "vitest/config";

// Builds the CLI (and its deps) once before the suite, then drives the binary.
export default defineConfig({
  test: {
    globalSetup: ["./tests/global-setup.ts"],
    testTimeout: 30_000,
  },
});
