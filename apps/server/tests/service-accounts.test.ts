/**
 * Service accounts: password-less, token-only identities for automation. Created
 * under `users:admin`, they authenticate with their bearer token but can never use
 * the browser login (no password). They appear in the users list with kind=service.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { UserListDtoSchema, UserTokenDtoSchema } from "@flowwright/api-contract";
import { hashToken } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

let work: string;
let store: RunStore;
let srv: TestServer | undefined;
let base: string;
const ADMIN = "fw_admin";
const auth = (t?: string): Record<string, string> => (t ? { authorization: `Bearer ${t}` } : {});
const req = (method: string, path: string, t?: string, body?: unknown): Promise<Response> =>
  body !== undefined
    ? fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...auth(t) }, body: JSON.stringify(body) })
    : fetch(`${base}${path}`, { method, headers: auth(t) });

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-sa-"));
  store = await openRunStore(join(work, "state.db"));
  store.addUser({ id: "u-admin", name: "alice", tokenHash: hashToken(ADMIN), role: "admin", createdAt: 1 });
  srv = await startTestServer({ store, logsRoot: join(work, "runs"), authMode: "required" });
  base = srv.base;
});
afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

describe("service accounts", () => {
  it("is gated by users:admin", async () => {
    store.addUser({ id: "u-viewer", name: "carol", tokenHash: hashToken("fw_viewer"), role: "viewer", createdAt: 2 });
    expect((await req("POST", "/api/admin/service-accounts", undefined, { name: "ci" })).status).toBe(401);
    expect((await req("POST", "/api/admin/service-accounts", "fw_viewer", { name: "ci" })).status).toBe(403);
  });

  it("creates a token-only account that authenticates but has no temporary password", async () => {
    const res = await req("POST", "/api/admin/service-accounts", ADMIN, { name: "ci-bot", role: "member" });
    expect(res.status).toBe(201);
    const created = UserTokenDtoSchema.parse(await res.json());
    expect(created).toMatchObject({ name: "ci-bot", role: "member" });
    expect(created.token).toMatch(/^fw_/);
    expect(created.temporaryPassword).toBeUndefined();

    // The token authenticates with the account's role.
    const me = (await (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${created.token}` } })).json()) as { name: string; role: string };
    expect(me).toMatchObject({ name: "ci-bot", role: "member" });
  });

  it("cannot sign in via the browser login (no password)", async () => {
    await req("POST", "/api/admin/service-accounts", ADMIN, { name: "ci-bot" });
    const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "ci-bot", password: "anything" }) });
    expect(login.status).toBe(401);
  });

  it("appears in the users list with kind=service; humans are kind=human", async () => {
    await req("POST", "/api/admin/service-accounts", ADMIN, { name: "ci-bot" });
    const users = UserListDtoSchema.parse(await (await req("GET", "/api/admin/users", ADMIN)).json());
    expect(users.find((u) => u.name === "ci-bot")?.kind).toBe("service");
    expect(users.find((u) => u.name === "alice")?.kind).toBe("human");
  });
});
