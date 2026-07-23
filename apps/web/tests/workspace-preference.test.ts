import { beforeEach, describe, expect, it } from "vitest";
import { lastWorkspaceSlug, migrateWorkspacePreference, rememberWorkspaceSlug } from "../src/shared/lib/workspace";

const list = [{ id: "ws-a", slug: "team-a" }, { id: "ws-b", slug: "team-b" }];

beforeEach(() => localStorage.clear());

describe("workspace navigation preference", () => {
  it("migrates the legacy workspace id to an immutable slug", () => {
    localStorage.setItem("fw.activeWorkspace", "ws-a");
    expect(migrateWorkspacePreference([{ id: "ws-a", slug: "team-a" }])).toBe("team-a");
    expect(lastWorkspaceSlug()).toBe("team-a");
    expect(localStorage.getItem("fw.activeWorkspace")).toBeNull();
  });

  it("drops a last slug the caller can no longer access", () => {
    localStorage.setItem("fw.lastWorkspaceSlug", "departed-team");
    expect(migrateWorkspacePreference([{ id: "ws-a", slug: "team-a" }])).toBeNull();
    expect(lastWorkspaceSlug()).toBeNull();
  });

  it("keeps each principal's default separate in a shared browser", () => {
    rememberWorkspaceSlug("team-a", "u1");
    expect(lastWorkspaceSlug("u1")).toBe("team-a");
    // A second account on the same profile sees no default, not u1's.
    expect(lastWorkspaceSlug("u2")).toBeNull();
    expect(migrateWorkspacePreference(list, "u2")).toBeNull();
    expect(lastWorkspaceSlug("u1")).toBe("team-a");
  });

  it("does not let a legacy global key leak to a later account", () => {
    localStorage.setItem("fw.lastWorkspaceSlug", "team-a");
    // First principal to resolve folds the legacy key and clears it.
    expect(migrateWorkspacePreference(list, "u1")).toBe("team-a");
    expect(migrateWorkspacePreference(list, "u2")).toBeNull();
  });
});
