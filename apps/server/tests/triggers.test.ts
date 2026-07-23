import "reflect-metadata";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type ProjectRow, type RunStore } from "@flowwright/runtime";
import { createScheduler, normalizeRepo, verifyWebhook } from "@flowwright/control-plane";
import { startTestServer, type TestServer } from "./start-server.js";

let work: string;
let store: RunStore;
let srv: TestServer | undefined;

function proj(over: Partial<ProjectRow> = {}): ProjectRow {
  return {
    id: "proj-1",
    workspaceId: "ws-default", name: "app",
    repo: "https://github.com/acme/app.git",
    branch: null,
    file: "pipeline.ts",
    setup: null,
    schedule: null,
    archived: false,
    createdAt: 0,
    requiredLabels: [],
    requiredCapabilities: [], priority: 0, maxConcurrency: null, preferredLabels: [],
    ...over,
    slug: over.slug ?? (over.id ?? "proj-1"),
  };
}

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "fw-trig-"));
  store = await openRunStore(join(work, "state.db"));
});

afterEach(async () => {
  if (srv) await srv.close();
  srv = undefined;
  store.close();
  await rm(work, { recursive: true, force: true });
});

describe("webhook helpers", () => {
  it("normalizes https/ssh/bare repo URLs to the same key", () => {
    const k = "github.com/acme/app";
    expect(normalizeRepo("https://github.com/acme/app.git")).toBe(k);
    expect(normalizeRepo("git@github.com:acme/app.git")).toBe(k);
    expect(normalizeRepo("https://github.com/acme/app/")).toBe(k);
    expect(normalizeRepo("HTTPS://GitHub.com/ACME/App")).toBe(k);
  });

  it("verifies a GitHub HMAC signature and a GitLab token", () => {
    const body = `{"hello":"world"}`;
    const sig = `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`;
    expect(verifyWebhook("github", { "x-hub-signature-256": sig }, body, "s3cret")).toBe(true);
    expect(verifyWebhook("github", { "x-hub-signature-256": "sha256=bad" }, body, "s3cret")).toBe(false);
    expect(verifyWebhook("gitlab", { "x-gitlab-token": "s3cret" }, body, "s3cret")).toBe(true);
    expect(verifyWebhook("gitlab", { "x-gitlab-token": "nope" }, body, "s3cret")).toBe(false);
  });
});

describe("webhook endpoint", () => {
  const secret = "hooktoken";

  async function start(opts: { webhookSecret?: string } = {}): Promise<string> {
    srv = await startTestServer({
      store,
      logsRoot: join(work, "runs"),
      ...(opts.webhookSecret !== undefined ? { webhookSecret: opts.webhookSecret } : {}),
    });
    return srv.base;
  }

  function githubPush(base: string, payload: unknown): Promise<Response> {
    const body = JSON.stringify(payload);
    const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    return fetch(`${base}/api/webhooks/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": sig },
      body,
    });
  }

  it("triggers the matching project on a verified push", async () => {
    store.addProject(proj());
    const base = await start({ webhookSecret: secret });
    const res = await githubPush(base, {
      ref: "refs/heads/main",
      repository: { clone_url: "https://github.com/acme/app.git" },
    });
    expect(res.status).toBe(202);
    expect((await res.json()) as unknown).toMatchObject({ triggered: ["proj-1"], branch: "main" });
  });

  it("rejects an invalid signature with 401", async () => {
    store.addProject(proj());
    const base = await start({ webhookSecret: secret });
    const res = await fetch(`${base}/api/webhooks/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": "sha256=wrong" },
      body: JSON.stringify({ ref: "refs/heads/main", repository: { clone_url: "https://github.com/acme/app.git" } }),
    });
    expect(res.status).toBe(401);
  });

  it("returns 404 when webhooks are not configured", async () => {
    const base = await start({});
    const res = await githubPush(base, { ref: "refs/heads/main", repository: { clone_url: "https://github.com/acme/app.git" } });
    expect(res.status).toBe(404);
  });

  it("honors a project's branch pin", async () => {
    store.addProject(proj({ branch: "release" }));
    const base = await start({ webhookSecret: secret });

    const onMain = await githubPush(base, { ref: "refs/heads/main", repository: { clone_url: "https://github.com/acme/app.git" } });
    expect((await onMain.json()) as unknown).toMatchObject({ triggered: [] });

    const onRelease = await githubPush(base, { ref: "refs/heads/release", repository: { clone_url: "https://github.com/acme/app.git" } });
    expect((await onRelease.json()) as unknown).toMatchObject({ triggered: ["proj-1"] });
  });

  it("ignores non-push events", async () => {
    store.addProject(proj());
    const base = await start({ webhookSecret: secret });
    const body = JSON.stringify({ action: "opened" });
    const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    const res = await fetch(`${base}/api/webhooks/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-hub-signature-256": sig },
      body,
    });
    expect(res.status).toBe(202);
    expect((await res.json()) as unknown).toMatchObject({ ignored: expect.stringContaining("not a push") });
  });
});

describe("scheduler", () => {
  it("fires due projects once per minute and skips others", async () => {
    store.addProject(proj({ id: "due", schedule: "30 14 * * *" }));
    store.addProject(proj({ id: "not-due", schedule: "0 0 * * *" }));
    store.addProject(proj({ id: "no-schedule", schedule: null }));

    const fired: string[] = [];
    const sched = createScheduler({ store, trigger: (p) => fired.push(p.id) });
    const at1430 = new Date(2026, 5, 22, 14, 30, 0);

    await sched.tick(at1430);
    expect(fired).toEqual(["due"]);

    // same minute → idempotent (no double fire)
    await sched.tick(new Date(2026, 5, 22, 14, 30, 40));
    expect(fired).toEqual(["due"]);

    // next matching day → fires again
    await sched.tick(new Date(2026, 5, 23, 14, 30, 0));
    expect(fired).toEqual(["due", "due"]);
  });

  it("never fires an archived scheduled project", async () => {
    store.addProject(proj({ id: "arch", schedule: "30 14 * * *", archived: true }));
    const fired: string[] = [];
    await createScheduler({ store, trigger: (p) => fired.push(p.id) }).tick(new Date(2026, 5, 22, 14, 30, 0));
    expect(fired).toEqual([]);
  });
});
