import { describe, it, expect } from "vitest";
import { isPostgresSelected, openStore } from "../src/index.js";

// Selector unit tests — no container needed (the SQLite branch + the predicate).
describe("store selection", () => {
  it("picks Postgres only when a non-empty databaseUrl is given", () => {
    expect(isPostgresSelected({ databaseUrl: "postgres://x" })).toBe(true);
    expect(isPostgresSelected({ databaseUrl: "  " })).toBe(false);
    expect(isPostgresSelected({ databaseUrl: undefined })).toBe(false);
    expect(isPostgresSelected({})).toBe(false);
  });

  it("opens a working SQLite store when no databaseUrl is configured", async () => {
    const store = await openStore({ sqlitePath: ":memory:" });
    try {
      await store.addProject({
        id: "p1",
        workspaceId: "ws-default",
        slug: "p1",
        name: "app",
        repo: "r",
        branch: null,
        file: "pipeline.ts",
        setup: null,
        schedule: null,
        archived: false,
        createdAt: 0,
        requiredLabels: [],
        requiredCapabilities: [],
        priority: 0,
        maxConcurrency: null,
        preferredLabels: [],
      });
      expect((await store.getProject("p1"))?.name).toBe("app");
    } finally {
      await store.close();
    }
  });
});
