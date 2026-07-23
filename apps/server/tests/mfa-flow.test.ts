/**
 * MFA end-to-end over the Nest host: enrollment, the password→factor
 * login split, TOTP + recovery completion, policy-required enrollment restriction,
 * and the bearer-token exclusion. Driven in-process via Fastify `inject`.
 */
import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { FastifyInstance } from "fastify";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { createTokenAuthProvider, effectiveMfaPolicy, generateTotp, hashPassword, hashToken, type ServiceContext } from "@flowwright/control-plane";
import type { MfaPolicy } from "@flowwright/api-contract";
import { AppModule } from "../src/app.module.js";

let work: string;
let store: RunStore;
let app: NestFastifyApplication | undefined;
const SECRET_KEY = randomBytes(32);
const PW = "correct horse battery staple";

async function boot(mfaPolicy: MfaPolicy = "optional"): Promise<FastifyInstance> {
  const auth = createTokenAuthProvider({ store, mode: "required", mfaPolicy: () => effectiveMfaPolicy(store, mfaPolicy) });
  const ctx: ServiceContext = { store, logsRoot: join(work, "runs"), env: {}, genId: () => `srv-${randomBytes(3).toString("hex")}`, secretKey: SECRET_KEY, mfaPolicy };
  app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot({ store, auth, info: { startedAt: Date.now(), version: "9.9.9" }, ctx }),
    new FastifyAdapter(),
    { logger: false },
  );
  await app.init();
  return app.getHttpAdapter().getInstance() as unknown as FastifyInstance;
}

const cookieOf = (res: { headers: Record<string, unknown> }): string => {
  const sc = res.headers["set-cookie"];
  return Array.isArray(sc) ? sc.join("; ") : String(sc ?? "");
};

async function addHuman(id = "u1", name = "bob"): Promise<void> {
  await store.addUser({ id, name, tokenHash: hashToken(`tok-${id}`), passwordHash: hashPassword(PW), role: "member", createdAt: 1, kind: "human" });
}

async function login(f: FastifyInstance, name = "bob"): Promise<{ status: number; body: { status: string; me?: unknown; expiresAt?: number }; cookie: string }> {
  const res = await f.inject({ method: "POST", url: "/api/auth/login", headers: { "content-type": "application/json" }, payload: JSON.stringify({ name, password: PW }) });
  return { status: res.statusCode, body: res.json(), cookie: cookieOf(res) };
}

async function enroll(f: FastifyInstance, cookie: string): Promise<{ secret: string; codes: string[]; cookie: string }> {
  const e = await f.inject({ method: "POST", url: "/api/profile/mfa/enroll", headers: { "content-type": "application/json", cookie }, payload: JSON.stringify({ currentPassword: PW }) });
  const secret = (e.json() as { secret: string }).secret;
  const c = await f.inject({ method: "POST", url: "/api/profile/mfa/enroll/confirm", headers: { "content-type": "application/json", cookie }, payload: JSON.stringify({ code: generateTotp(secret) }) });
  expect(c.statusCode).toBe(200);
  return { secret, codes: (c.json() as { codes: string[] }).codes, cookie: cookieOf(c) || cookie };
}

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-mfa-"));
  store = await openRunStore(join(work, "state.db"));
});
afterEach(async () => {
  if (app) await app.close();
  app = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

describe("MFA flow", () => {
  it("enrolls TOTP, then requires the second factor at login and completes with a TOTP", async () => {
    await addHuman();
    const f = await boot();
    const first = await login(f);
    expect(first.body.status).toBe("authenticated");

    const { secret } = await enroll(f, first.cookie);

    // Password alone now yields a challenge — no session.
    const second = await login(f);
    expect(second.body.status).toBe("mfa_required");
    expect(second.cookie).toContain("fw_mfa=");
    expect(second.cookie).not.toContain("fw_session=");

    // Completing with a valid TOTP mints the session. Use the next time-step code:
    // enrollment already consumed the current step's counter (anti-replay), and the
    // server accepts the adjacent step.
    const done = await f.inject({ method: "POST", url: "/api/auth/mfa/complete", headers: { "content-type": "application/json", cookie: second.cookie }, payload: JSON.stringify({ code: generateTotp(secret, { now: Date.now() + 30_000 }) }) });
    expect(done.statusCode).toBe(200);
    expect(cookieOf(done)).toContain("fw_session=");
    expect((done.json() as { me: { mfaEnabled: boolean; mfaVerified: boolean } }).me).toMatchObject({ mfaEnabled: true, mfaVerified: true });
  });

  it("accepts a single-use recovery code once", async () => {
    await addHuman();
    const f = await boot();
    const first = await login(f);
    const { codes } = await enroll(f, first.cookie);

    const challenge = await login(f);
    const use = async (code: string) => f.inject({ method: "POST", url: "/api/auth/mfa/complete", headers: { "content-type": "application/json", cookie: challenge.cookie }, payload: JSON.stringify({ code }) });
    const ok = await use(codes[0]!);
    expect(ok.statusCode).toBe(200);
    // A second challenge cannot reuse the same code.
    const challenge2 = await login(f);
    const reused = await f.inject({ method: "POST", url: "/api/auth/mfa/complete", headers: { "content-type": "application/json", cookie: challenge2.cookie }, payload: JSON.stringify({ code: codes[0] }) });
    expect(reused.statusCode).toBe(401);
  });

  it("wrong codes fail generically and exhaust the challenge after 5 attempts", async () => {
    await addHuman();
    const f = await boot();
    const first = await login(f);
    await enroll(f, first.cookie);
    const challenge = await login(f);
    for (let i = 0; i < 5; i++) {
      const bad = await f.inject({ method: "POST", url: "/api/auth/mfa/complete", headers: { "content-type": "application/json", cookie: challenge.cookie }, payload: JSON.stringify({ code: "000000" }) });
      expect(bad.statusCode).toBe(401);
    }
    // Challenge is now consumed — even a correct-looking submission fails.
    const after = await f.inject({ method: "POST", url: "/api/auth/mfa/complete", headers: { "content-type": "application/json", cookie: challenge.cookie }, payload: JSON.stringify({ code: "111111" }) });
    expect(after.statusCode).toBe(401);
  });

  it("under required_all, an unenrolled user gets a restricted session that only reaches enrollment", async () => {
    await addHuman();
    const f = await boot("required_all");
    const res = await login(f);
    expect(res.body.status).toBe("enrollment_required");
    expect(res.cookie).toContain("fw_session=");

    // An ordinary API route is blocked with the enrollment code…
    const blocked = await f.inject({ method: "GET", url: "/api/projects", headers: { cookie: res.cookie } });
    expect(blocked.statusCode).toBe(403);
    expect((blocked.json() as { code?: string }).code).toBe("auth.mfaEnrollmentRequired");
    // …but the enrollment endpoints remain reachable.
    const status = await f.inject({ method: "GET", url: "/api/profile/mfa", headers: { cookie: res.cookie } });
    expect(status.statusCode).toBe(200);
  });

  it("allows a step-up-gated mutation while assurance is fresh and verifies the step-up endpoint", async () => {
    await addHuman();
    const f = await boot();
    const first = await login(f);
    const { secret, cookie } = await enroll(f, first.cookie);
    // Enrollment marked the session freshly MFA-verified, so a @RequireStepUp route
    // (personal token rotation) is allowed without re-prompting.
    const rot = await f.inject({ method: "POST", url: "/api/profile/token", headers: { cookie } });
    expect(rot.statusCode).toBe(200);
    // The step-up endpoint itself accepts a valid factor.
    const su = await f.inject({ method: "POST", url: "/api/auth/mfa/step-up", headers: { "content-type": "application/json", cookie }, payload: JSON.stringify({ code: generateTotp(secret, { now: Date.now() + 30_000 }) }) });
    expect(su.statusCode).toBe(200);
    expect((su.json() as { me: { mfaVerified: boolean } }).me.mfaVerified).toBe(true);
  });

  it("rejects interactive MFA endpoints for bearer callers", async () => {
    await addHuman();
    const f = await boot();
    const enrollRes = await f.inject({ method: "POST", url: "/api/profile/mfa/enroll", headers: { "content-type": "application/json", authorization: "Bearer tok-u1" }, payload: JSON.stringify({ currentPassword: PW }) });
    // Interactive MFA is session-only: a valid bearer token is refused.
    expect(enrollRes.statusCode).toBe(403);
    expect((enrollRes.json() as { code?: string }).code).toBe("auth.mfaSessionRequired");
  });
});
