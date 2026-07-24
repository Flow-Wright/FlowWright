import { describe, expect, it } from "vitest";
import type { MeDto } from "@flowwright/api-contract";
import { can, permissionHint } from "../src/shared/lib/permissions";

const me = (over: Partial<MeDto>): MeDto => ({ authenticated: true, open: false, role: "viewer", permissions: [], ...over });

describe("can()", () => {
  it("denies everything when there is no session", () => {
    expect(can(undefined, "run:trigger")).toBe(false);
  });

  it("grants every permission on an open server (implicit admin)", () => {
    expect(can(me({ open: true, authenticated: false, role: "admin" }), "users:admin")).toBe(true);
    expect(can(me({ open: true, authenticated: false, role: "admin" }), "project:delete")).toBe(true);
  });

  it("reads the server-resolved permissions, not the role name", () => {
    const member = me({ role: "member", permissions: ["run:read", "run:trigger", "run:cancel", "run:retry"] });
    expect(can(member, "run:trigger")).toBe(true);
    expect(can(member, "project:create")).toBe(false);

    const viewer = me({ role: "viewer", permissions: ["run:read"] });
    expect(can(viewer, "run:read")).toBe(true);
    expect(can(viewer, "run:trigger")).toBe(false);
  });
});

describe("permissionHint()", () => {
  it("is undefined when allowed", () => {
    expect(permissionHint(me({ permissions: ["run:read"] }), "run:read")).toBeUndefined();
  });

  it("suggests signing in when unauthenticated, else names the role limit", () => {
    expect(permissionHint(undefined, "run:trigger")).toContain("Sign in");
    expect(permissionHint(me({ role: "viewer", authenticated: true }), "project:create")).toContain("viewer");
  });
});
