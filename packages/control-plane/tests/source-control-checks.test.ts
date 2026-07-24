/**
 * GitHub-style rich check runs (the `richChecks` capability). A provider that
 * advertises richChecks gets a Check run (create then update the same id) *instead*
 * of a commit status, with a failing-test summary + best-effort file/line annotations
 * built from the run's JUnit artifacts. Offline over an in-memory store + fake provider.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunStore, type RunStore } from "@flowwright/runtime";
import type { Principal } from "../src/auth.js";
import * as svc from "../src/services/index.js";
import * as ws from "../src/workspaces.js";
import { userActor } from "../src/workspace-access.js";
import { SourceControlProviderRegistry } from "../src/source-control/provider-adapter.js";
import { FakeSourceControlProvider, fakeRepository } from "../src/source-control/fake-provider.js";
import { connectInstallation } from "../src/provider-installations.js";
import { linkProjectRepository } from "../src/repository-links.js";
import { reportRunStatus } from "../src/source-control/status-reporter.js";

let dir: string;
let store: RunStore;
let fake: FakeSourceControlProvider;
const clock = 1000;
const admin: Principal = { id: "u-admin", name: "admin", role: "admin" };

function ctx(): svc.ServiceContext {
  return { store, logsRoot: join(dir, "runs"), env: {}, now: () => clock, genId: () => "r1", actor: "tester", providerRegistry: new SourceControlProviderRegistry([fake]), externalBaseUrl: "https://fw.test" };
}

async function setupRun(): Promise<void> {
  const wsr = await ws.createWorkspace(ctx(), admin, { slug: "team", name: "Team" });
  if (!wsr.ok) throw new Error("ws");
  const inst = await connectInstallation(ctx(), userActor(admin), wsr.value.id, "fake", { providerInstallationId: "gh-a" });
  if (!inst.ok) throw new Error("inst");
  const project = await svc.createProject(ctx(), { name: "linked", repo: "r", workspaceId: wsr.value.id });
  if (!project.ok) throw new Error("proj");
  const link = await linkProjectRepository(ctx(), userActor(admin), wsr.value.id, project.value.id, { installationId: inst.value.id, providerRepositoryId: "100", pipelinePath: "pipeline.ts" });
  if (!link.ok) throw new Error("link");
  await store.enqueueRun({ id: "run-1", pipeline: "linked", projectId: project.value.id, queuedAt: clock, triggeredBy: "provider:fake", source: { provider: "fake", repositoryId: "100", eventType: "push", ref: "refs/heads/main", sha: "sha-abc", headRef: "main", deliveryId: "del-1" } });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-checks-"));
  store = await openRunStore(join(dir, "state.db"));
  fake = new FakeSourceControlProvider({ capabilities: { richChecks: true }, installations: [{ providerInstallationId: "gh-a", accountId: "a", accountLogin: "acme", repositories: [fakeRepository({ providerRepositoryId: "100", owner: "acme", name: "api" })] }] });
  await store.addUser({ id: admin.id, name: admin.name, tokenHash: "th", role: admin.role, createdAt: 0, email: null, passwordHash: null, forcePasswordChange: false });
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("check runs (richChecks)", () => {
  it("creates then updates one check run (replacing the commit status) and stores its id", async () => {
    await setupRun();
    // queued → running: creates the check run, no commit status.
    expect(await reportRunStatus(ctx(), (await store.getRun("run-1"))!)).toBe(true);
    expect(fake.checkRunCalls).toHaveLength(1);
    expect(fake.checkRunCalls[0]).toMatchObject({ op: "create", input: { sha: "sha-abc", status: "running", name: "linked" } });
    expect(fake.statusCalls).toHaveLength(0); // replaced, not augmented
    expect((await store.getRun("run-1"))!.checkRunId).toBe("check-1");

    // terminal: updates the SAME check run (no second create).
    await store.startRun({ id: "run-1", pipeline: "linked", startedAt: clock });
    await store.finishRun("run-1", { status: "success", exitCode: 0, finishedAt: clock + 5, durationMs: 5 });
    expect(await reportRunStatus(ctx(), (await store.getRun("run-1"))!)).toBe(true);
    expect(fake.checkRunCalls).toHaveLength(2);
    expect(fake.checkRunCalls[1]).toMatchObject({ op: "update", ref: { checkRunId: "check-1" }, input: { status: "succeeded" } });
  });

  it("annotates failing tests from a JUnit artifact (best-effort file:line)", async () => {
    await setupRun();
    await store.startRun({ id: "run-1", pipeline: "linked", startedAt: clock });
    await store.finishRun("run-1", { status: "failed", exitCode: 1, finishedAt: clock + 5, durationMs: 5 });
    await mkdir(join(dir, "runs", "run-1", "artifacts"), { recursive: true });
    const xml = `<testsuite name="unit" tests="2" failures="1"><testcase name="adds" classname="math"/><testcase name="divides" classname="math"><failure message="Expected 2 at src/math.ts:12">boom</failure></testcase></testsuite>`;
    await writeFile(join(dir, "runs", "run-1", "artifacts", "report.xml"), xml);
    await store.addArtifact({ runId: "run-1", stageId: "test", name: "report.xml", sizeBytes: xml.length, sha256: "h", createdAt: clock });

    expect(await reportRunStatus(ctx(), (await store.getRun("run-1"))!)).toBe(true);
    const call = fake.checkRunCalls[0]!;
    expect(call.op).toBe("create");
    const out = call.op === "create" ? call.input.output : undefined;
    expect(out?.text).toContain("divides");
    expect(out?.annotations).toEqual([expect.objectContaining({ path: "src/math.ts", startLine: 12, level: "failure" })]);
  });
});
