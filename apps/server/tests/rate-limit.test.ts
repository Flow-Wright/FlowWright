import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { createRateLimiter, parseRateLimit } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

describe("createRateLimiter (token bucket)", () => {
  it("allows a burst up to the limit, then denies, then refills over time", () => {
    let t = 0;
    const rl = createRateLimiter({ limit: 3, windowMs: 3000, now: () => t }); // 1 token / 1000ms
    expect(rl.check("a").allowed).toBe(true);
    expect(rl.check("a").allowed).toBe(true);
    expect(rl.check("a")).toMatchObject({ allowed: true, remaining: 0 });
    const denied = rl.check("a");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(1000); // one token in 1s

    t = 1000; // one token refilled
    expect(rl.check("a").allowed).toBe(true);
    expect(rl.check("a").allowed).toBe(false);
  });

  it("tracks keys independently", () => {
    const rl = createRateLimiter({ limit: 1, windowMs: 1000, now: () => 0 });
    expect(rl.check("a").allowed).toBe(true);
    expect(rl.check("b").allowed).toBe(true); // different client, fresh bucket
    expect(rl.check("a").allowed).toBe(false);
  });
});

describe("parseRateLimit", () => {
  it("reads FW_RATE_LIMIT + FW_RATE_WINDOW_MS, undefined when unset", () => {
    expect(parseRateLimit({})).toBeUndefined();
    expect(parseRateLimit({ FW_RATE_LIMIT: "100" })).toEqual({ limit: 100, windowMs: 60_000 });
    expect(parseRateLimit({ FW_RATE_LIMIT: "10", FW_RATE_WINDOW_MS: "5000" })).toEqual({ limit: 10, windowMs: 5000 });
    expect(parseRateLimit({ FW_RATE_LIMIT: "0" })).toBeUndefined();
  });
});

describe("rate limiting over HTTP", () => {
  let dir: string;
  let store: RunStore;
  let srv: TestServer | undefined;
  let base: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fw-rl-"));
    store = await openRunStore(join(dir, "state.db"));
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), rateLimit: { limit: 2, windowMs: 60_000 } });
    base = srv.base;
  });
  afterEach(async () => {
    if (srv) await srv.close();
    srv = undefined;
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("returns 429 with Retry-After once the limit is exceeded", async () => {
    expect((await fetch(`${base}/api/runs`)).status).toBe(200);
    const second = await fetch(`${base}/api/runs`);
    expect(second.status).toBe(200);
    expect(second.headers.get("x-ratelimit-limit")).toBe("2");

    const third = await fetch(`${base}/api/runs`);
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBeTruthy();
    expect(((await third.json()) as { error: string }).error).toMatch(/rate limit/);
  });

  it("never rate-limits health probes", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect((await fetch(`${base}/api/health`)).status).toBe(200);
    }
  });
});

describe("login brute-force limiter (independent of the global rate limit)", () => {
  let dir: string;
  let store: RunStore;
  let srv: TestServer | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fw-llim-"));
    store = await openRunStore(join(dir, "state.db"));
    // No global rateLimit configured — the dedicated login limiter must still throttle.
    srv = await startTestServer({ store, logsRoot: join(dir, "runs"), authMode: "required" });
  });
  afterEach(async () => {
    if (srv) await srv.close();
    srv = undefined;
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("throttles repeated password attempts with 429 + auth.loginRateLimited", async () => {
    const attempt = async (): Promise<number> =>
      (
        await fetch(`${srv!.base}/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "victim", password: "wrong" }),
        })
      ).status;
    for (let i = 0; i < 10; i++) expect(await attempt()).not.toBe(429);
    const limited = await fetch(`${srv!.base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "victim", password: "wrong" }),
    });
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { code?: string }).code).toBe("auth.loginRateLimited");
  });
});
