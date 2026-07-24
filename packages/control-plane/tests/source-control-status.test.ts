/**
 * provider run-status reporting. Offline — a fake provider records
 * the statuses pushed to it over an in-memory store. Covers the run→provider-state
 * mapping, idempotency, degradation, convergence, and retry.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import { RUN_STATUSES, type RunStatus } from "@flowwright/api-contract";
import type { Principal } from "../src/auth.js";
import * as svc from "../src/services/index.js";
import * as ws from "../src/workspaces.js";
import { userActor } from "../src/workspace-access.js";
import { SourceControlProviderRegistry, type ProviderStatusRef, type RunStatusInput, type NormalizedRunStatus } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider, fakeRepository } from "../src/source-control/fake-provider.js";
import { connectInstallation } from "../src/provider-installations.js";
import { linkProjectRepository } from "../src/repository-links.js";
import { reportRunStatus, runStatusToReported, createStatusReporter } from "../src/source-control/status-reporter.js";

let dir: string;
let store: RunStore;
let fake: FakeSourceControlProvider;
let clock = 1000;

function makeFake(opts?: { commitStatus?: boolean; failFirst?: boolean }): FakeSourceControlProvider {
  const f = new FakeSourceControlProvider({
    ...(opts?.commitStatus === false ? { capabilities: { commitStatus: false } } : {}),
    installations: [{ providerInstallationId: "gh-a", accountId: "a", accountLogin: "acme", repositories: [fakeRepository({ providerRepositoryId: "100", owner: "acme", name: "api" })] }],
  });
  if (opts?.failFirst) {
    let calls = 0;
    const orig = f.createRunStatus.bind(f);
    f.createRunStatus = async (input: RunStatusInput): Promise<ProviderStatusRef> => {
      calls += 1;
      if (calls === 1) throw new Error("transient");
      return orig(input);
    };
  }
  return f;
}

function ctx(externalBaseUrl?: string): svc.ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => clock, genId: () => "r1", actor: "tester", providerRegistry: new SourceControlProviderRegistry([fake]), ...(externalBaseUrl !== undefined ? { externalBaseUrl } : {}) };
}

const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };

async function setupTriggeredRun(): Promise<string> {
  const wsr = await ws.createWorkspace(ctx(), admin, { slug: "team", name: "Team" });
  if (!wsr.ok) throw new Error("ws");
  const inst = await connectInstallation(ctx(), userActor(admin), wsr.value.id, "fake", { providerInstallationId: "gh-a" });
  if (!inst.ok) throw new Error("inst");
  const project = await svc.createProject(ctx(), { name: "linked", repo: "r", workspaceId: wsr.value.id });
  if (!project.ok) throw new Error("proj");
  const link = await linkProjectRepository(ctx(), userActor(admin), wsr.value.id, project.value.id, { installationId: inst.value.id, providerRepositoryId: "100", pipelinePath: "pipeline.ts" });
  if (!link.ok) throw new Error("link");
  await store.enqueueRun({ id: "run-1", pipeline: "linked", projectId: project.value.id, queuedAt: clock, triggeredBy: "provider:fake", source: { provider: "fake", repositoryId: "100", eventType: "push", ref: "refs/heads/main", sha: "sha-abc", headRef: "main", deliveryId: "del-1" } });
  return "run-1";
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-scm3-"));
  store = await openRunStore(join(dir, "state.db"));
  clock = 1000;
  fake = makeFake();
  await store.addUser({ id: admin.id, name: admin.name, tokenHash: "th", role: admin.role, createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("run status mapping", () => {
  it("collapses queued/running to one in-progress state and maps terminals", () => {
    expect(runStatusToReported("queued")).toBe("running");
    expect(runStatusToReported("running")).toBe("running");
    expect(runStatusToReported("success")).toBe("succeeded");
    expect(runStatusToReported("failed")).toBe("failed");
    expect(runStatusToReported("cancelled")).toBe("cancelled");
  });

  // Drift guard: every api-contract lifecycle status maps to an explicit provider
  // status, so adding a RunStatus forces a conscious mapping decision rather than
  // silently collapsing into the `running` default.
  it("maps every api-contract RUN_STATUSES member explicitly", () => {
    const expected: Record<RunStatus, NormalizedRunStatus> = {
      queued: "running",
      running: "running",
      success: "succeeded",
      failed: "failed",
      cancelled: "cancelled",
      skipped: "skipped",
    };
    for (const status of RUN_STATUSES) {
      expect(runStatusToReported(status)).toBe(expected[status]);
    }
  });
});

describe("reportRunStatus", () => {
  it("reports the details url and persists the reported state; is idempotent", async () => {
    const id = await setupTriggeredRun();
    const run = (await store.getRun(id))!;
    expect(await reportRunStatus(ctx("https://fw.test"), run)).toBe(true);
    expect(fake.statusCalls).toHaveLength(1);
    expect(fake.statusCalls[0]).toMatchObject({ status: "running", sha: "sha-abc", repositoryFullName: "acme/api", context: "flowwright" });
    // The reported state is persisted; a second call with the same status noops.
    const run2 = (await store.getRun(id))!;
    expect(run2.statusReported).toBe("running");
    expect(await reportRunStatus(ctx("https://fw.test"), run2)).toBe(false);
    expect(fake.statusCalls).toHaveLength(1);
  });

  it("degrades to a no-op when the provider lacks commitStatus", async () => {
    fake = makeFake({ commitStatus: false });
    const id = await setupTriggeredRun();
    const run = (await store.getRun(id))!;
    expect(await reportRunStatus(ctx(), run)).toBe(false);
    expect(fake.statusCalls).toHaveLength(0);
  });
});

describe("status reconciler", () => {
  it("converges queued→running→success to the correct final status", async () => {
    const id = await setupTriggeredRun();
    const reporter = createStatusReporter({ ctx: ctx("https://fw.test") });

    await reporter.tick(clock); // queued → running
    await store.startRun({ id, pipeline: "linked", startedAt: clock }); // don't overwrite project_id
    await reporter.tick(clock); // still running → no new report
    await store.finishRun(id, { status: "success", exitCode: 0, finishedAt: clock + 10, durationMs: 10 });
    await reporter.tick(clock); // success

    expect(fake.statusCalls.map((c) => c.status)).toEqual(["running", "succeeded"]);
    expect((await store.getRun(id))?.statusReported).toBe("succeeded");
    // A terminal, reported run drops out of the candidate set.
    expect(await store.listRunsNeedingStatusReport({ since: 0 })).toHaveLength(0);
  });

  it("retries after a transient reporting failure", async () => {
    fake = makeFake({ failFirst: true });
    const id = await setupTriggeredRun();
    const reporter = createStatusReporter({ ctx: ctx() });
    await reporter.tick(clock); // first attempt throws → not persisted
    expect((await store.getRun(id))?.statusReported).toBeNull();
    await reporter.tick(clock); // retried → succeeds
    expect((await store.getRun(id))?.statusReported).toBe("running");
  });
});
