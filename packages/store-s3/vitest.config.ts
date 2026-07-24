import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Testcontainers boots a real PostgreSQL image; give container startup and
    // the parity suites room beyond Vitest's 5s default.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
