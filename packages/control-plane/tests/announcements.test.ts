import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import {
  createAnnouncement,
  deleteAnnouncement,
  listActiveAnnouncements,
  listAnnouncements,
  updateAnnouncement,
} from "../src/announcements.js";
import type { ServiceContext } from "../src/services/index.js";

let work: string;
let store: RunStore;
let ctx: ServiceContext;
let seq = 0;
let clock = 1000;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-ann-"));
  store = await openRunStore(join(work, "state.db"));
  seq = 0;
  clock = 1000;
  ctx = { store, logsRoot: join(work, "runs"), env: {}, genId: () => `a${++seq}`, actor: "admin", now: () => clock };
});

afterEach(async () => {
  store.close();
  await rm(work, { recursive: true, force: true });
});

const unwrap = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.value;
};

describe("announcements service", () => {
  it("creates with defaults, stamps actor + timestamps, and audits", async () => {
    const dto = unwrap(await createAnnouncement(ctx, { body: "**hi**" }));
    expect(dto).toMatchObject({ id: "a1", body: "**hi**", level: "info", enabled: true, dismissible: true, createdBy: "admin", updatedBy: "admin", createdAt: 1000, updatedAt: 1000 });
    const audit = await store.listAudit({ limit: 10 });
    expect(audit.some((e) => e.action === "announcement.create")).toBe(true);
  });

  it("rejects an empty body and endsAt before startsAt", async () => {
    expect((await createAnnouncement(ctx, { body: "  " })).ok).toBe(false);
    expect((await createAnnouncement(ctx, { body: "x", startsAt: 200, endsAt: 100 })).ok).toBe(false);
  });

  it("lists only enabled announcements inside their schedule window, highest priority first", async () => {
    unwrap(await createAnnouncement(ctx, { body: "always" }));
    unwrap(await createAnnouncement(ctx, { body: "off", enabled: false }));
    unwrap(await createAnnouncement(ctx, { body: "windowed", startsAt: 100, endsAt: 200, priority: 5 }));
    clock = 150;
    // priority 5 (windowed) sorts before priority 0 (always).
    const active = unwrap(await listActiveAnnouncements(ctx, "admin")).map((a) => a.body);
    expect(active).toEqual(["windowed", "always"]);
    clock = 50;
    expect(unwrap(await listActiveAnnouncements(ctx, "admin")).map((a) => a.body)).toEqual(["always"]);
    expect(unwrap(await listAnnouncements(ctx)).length).toBe(3);
  });

  it("filters active announcements by the viewer's role; empty targetRoles = everyone", async () => {
    unwrap(await createAnnouncement(ctx, { body: "everyone" }));
    unwrap(await createAnnouncement(ctx, { body: "admins", targetRoles: ["admin"] }));
    unwrap(await createAnnouncement(ctx, { body: "members", targetRoles: ["member", "viewer"] }));
    expect(unwrap(await listActiveAnnouncements(ctx, "admin")).map((a) => a.body).sort()).toEqual(["admins", "everyone"]);
    expect(unwrap(await listActiveAnnouncements(ctx, "member")).map((a) => a.body).sort()).toEqual(["everyone", "members"]);
    expect(unwrap(await listActiveAnnouncements(ctx, "viewer")).map((a) => a.body).sort()).toEqual(["everyone", "members"]);
  });

  it("persists title/priority/targetRoles and updates a subset of fields, 404s on unknown id", async () => {
    const created = unwrap(await createAnnouncement(ctx, { body: "orig", title: "Heads up", priority: 3, targetRoles: ["admin"] }));
    expect(created).toMatchObject({ title: "Heads up", priority: 3, targetRoles: ["admin"] });
    clock = 2000;
    const updated = unwrap(await updateAnnouncement(ctx, "a1", { level: "critical", priority: 9 }));
    expect(updated).toMatchObject({ body: "orig", title: "Heads up", level: "critical", priority: 9, targetRoles: ["admin"], updatedAt: 2000 });
    expect((await updateAnnouncement(ctx, "nope", { body: "x" })).ok).toBe(false);
  });

  it("deletes and reports missing", async () => {
    unwrap(await createAnnouncement(ctx, { body: "bye" }));
    expect(unwrap(await deleteAnnouncement(ctx, "a1")).deleted).toBe(true);
    expect((await deleteAnnouncement(ctx, "a1")).ok).toBe(false);
  });
});
