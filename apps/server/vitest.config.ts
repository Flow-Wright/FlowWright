import { defineConfig } from "vitest/config";

// These are HTTP integration tests that boot a Nest app (+ git/worker execution)
// per test, so under the fork pool a beforeEach can exceed the default 10s hook
// timeout — bump it, and cap fork concurrency to keep contention bounded.
export default defineConfig({
  test: {
    pool: "forks",
    // These boot a real Nest app (+ git/worker execution) per test, so a
    // beforeEach can run long under load — keep a generous hook timeout.
    hookTimeout: 30_000,
  },
});
