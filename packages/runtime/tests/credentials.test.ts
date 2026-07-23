import { describe, it, expect } from "vitest";
import { readFileSync, existsSync, statSync } from "node:fs";
import { pipeline, stage, sh, buildExecutionPlan, type ExecEvent, type IRStep, type IRStage } from "@flowwright/core";
import { runPlan } from "../src/run.js";
import type { StepExecutor, StepRunContext, StepRunResult } from "../src/executor.js";
import type { Redactor, StageCredentialResolver } from "../src/run.js";

const SECRET = "s3cr3t-VALUE-xyz";

/** Captures the env each step received and echoes a chunk that prints TOKEN. */
class EnvCapture implements StepExecutor {
  readonly envByStep = new Map<string, Record<string, string>>();
  run(step: IRStep, ctx: StepRunContext): Promise<StepRunResult> {
    this.envByStep.set(step.id, ctx.env);
    ctx.onOutput("stdout", `TOKEN=${ctx.env["TOKEN"] ?? "absent"}\n`);
    return Promise.resolve({ status: "success", exitCode: 0 });
  }
}

/** A minimal incremental redactor (mirrors the control-plane MutableRedactor). */
function makeRedactor(): Redactor {
  const vals = new Set<string>();
  return {
    register: (vs) => vs.forEach((v) => vals.add(v)),
    redact: (t) => {
      let o = t;
      for (const v of vals) o = o.split(v).join("***");
      return o;
    },
  };
}

/** Two stages: only `publish` declares a credential; `after` declares none. */
function twoStagePlan(): ReturnType<typeof buildExecutionPlan> {
  return buildExecutionPlan(
    pipeline({
      name: "app",
      stages: [
        stage("Publish", { credentials: [{ id: "app-token", env: "TOKEN" }], run: async () => void (await sh`echo publish`) }),
        stage("After", { needs: ["publish"], run: async () => void (await sh`echo after`) }),
      ],
    }),
  );
}

describe("runPlan — stage credentials", () => {
  it("injects a declared credential into only the declaring stage", async () => {
    const fake = new EnvCapture();
    const resolve: StageCredentialResolver = async (s: IRStage) =>
      s.id === "publish" ? { env: { TOKEN: SECRET }, values: [SECRET] } : { env: {}, values: [] };

    const events: ExecEvent[] = [];
    const res = await runPlan(await twoStagePlan(), {
      executor: fake,
      emit: (e) => events.push(e),
      redact: makeRedactor(),
      resolveStageCredentials: resolve,
    });

    expect(res.status).toBe("success");
    // The declaring stage's step sees the value; the sibling never does.
    expect(fake.envByStep.get("publish:0")?.["TOKEN"]).toBe(SECRET);
    expect(fake.envByStep.get("after:0")?.["TOKEN"]).toBeUndefined();
  });

  it("redacts the credential value in output — including the first chunk", async () => {
    const fake = new EnvCapture();
    const resolve: StageCredentialResolver = async (s: IRStage) =>
      s.id === "publish" ? { env: { TOKEN: SECRET }, values: [SECRET] } : { env: {}, values: [] };

    const events: ExecEvent[] = [];
    await runPlan(await twoStagePlan(), { executor: fake, emit: (e) => events.push(e), redact: makeRedactor(), resolveStageCredentials: resolve });

    const chunks = events.filter((e) => e.type === "step.output").map((e) => (e as { chunk: string }).chunk);
    // No emitted chunk leaks the raw value (register-before-emit ordering).
    expect(chunks.join("")).not.toContain(SECRET);
    // The publish step's very first (and only) chunk is masked.
    const publishChunk = events.find((e) => e.type === "step.output" && (e as { stageId: string }).stageId === "publish");
    expect((publishChunk as { chunk: string }).chunk).toMatch(/^\[\d{2}:\d{2}:\d{2}\] TOKEN=\*\*\*\n$/);
  });

  it("fails the stage closed when resolution rejects, and leaks nothing", async () => {
    const fake = new EnvCapture();
    const resolve: StageCredentialResolver = async () => {
      throw new Error(`credential resolution failed: ${SECRET}`); // even a leaky error must not surface
    };

    const events: ExecEvent[] = [];
    const res = await runPlan(await twoStagePlan(), { executor: fake, emit: (e) => events.push(e), redact: makeRedactor(), resolveStageCredentials: resolve });

    expect(res.status).toBe("failed");
    // The publish stage never ran a step; the dependent stage was skipped.
    expect(fake.envByStep.has("publish:0")).toBe(false);
    const publishFinished = events.find((e) => e.type === "stage.finished" && (e as { stageId: string }).stageId === "publish");
    expect((publishFinished as { status: string }).status).toBe("failed");
    // The thrown error (with the secret) is never echoed into the event stream.
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it("materializes a file binding to a temp file (mode 0600) and deletes it after the stage", async () => {
    const KEY = "-----BEGIN KEY-----\nabc123\n-----END KEY-----";
    let observedPath: string | undefined;
    let observedContents: string | undefined;
    let observedMode: number | undefined;
    const exec: StepExecutor = {
      run(_step, ctx) {
        const p = ctx.env["KUBECONFIG"];
        observedPath = p;
        if (p !== undefined && existsSync(p)) {
          observedContents = readFileSync(p, "utf8");
          observedMode = statSync(p).mode & 0o777;
        }
        ctx.onOutput("stdout", `kubeconfig at ${p}\n`);
        return Promise.resolve({ status: "success", exitCode: 0 });
      },
    };
    const plan = await buildExecutionPlan(
      pipeline({ name: "f", stages: [stage("Deploy", { credentials: [{ id: "kc", as: "secretFile", env: "KUBECONFIG" }], run: async () => void (await sh`echo go`) })] }),
    );
    const resolve: StageCredentialResolver = async () => ({ env: {}, files: [{ pathVar: "KUBECONFIG", contents: KEY }], values: [KEY] });
    const events: ExecEvent[] = [];
    const res = await runPlan(plan, { executor: exec, emit: (e) => events.push(e), redact: makeRedactor(), resolveStageCredentials: resolve });

    expect(res.status).toBe("success");
    // The step saw a real temp file with the key contents at mode 0600…
    expect(observedContents).toBe(KEY);
    expect(observedMode).toBe(0o600);
    // …and it is gone once the stage finished (cleanup in finally).
    expect(observedPath && existsSync(observedPath)).toBeFalsy();
    // The path is referenced in output but the key contents never leak.
    expect(JSON.stringify(events)).not.toContain("abc123");
  });

  it("mounts a file binding into a container stage (in-container path, env repointed)", async () => {
    let seen: { hostPath: string; containerPath: string; env: string } | undefined;
    const exec: StepExecutor = {
      run(_step, ctx) {
        seen = ctx.credentialFiles?.[0] as typeof seen;
        return Promise.resolve({ status: "success", exitCode: 0 });
      },
    };
    const plan = await buildExecutionPlan(
      pipeline({ name: "f", stages: [stage("Deploy", { container: "node:22", credentials: [{ id: "kc", as: "secretFile", env: "KUBECONFIG" }], run: async () => void (await sh`echo go`) })] }),
    );
    const resolve: StageCredentialResolver = async () => ({ env: {}, files: [{ pathVar: "KUBECONFIG", contents: "secret-file-body" }], values: ["secret-file-body"] });
    const events: ExecEvent[] = [];
    const res = await runPlan(plan, { executor: exec, emit: (e) => events.push(e), redact: makeRedactor(), resolveStageCredentials: resolve });
    expect(res.status).toBe("success");
    // The executor gets a mount whose in-container path (not the host path) is what
    // the container should see; the Docker executor turns this into -v …:ro + -e.
    expect(seen?.env).toBe("KUBECONFIG");
    expect(seen?.containerPath).toBe("/run/flowwright-creds/KUBECONFIG");
    expect(JSON.stringify(events)).not.toContain("secret-file-body");
  });

  it("ignores the resolver for stages that declare no credentials", async () => {
    const fake = new EnvCapture();
    let calls = 0;
    const resolve: StageCredentialResolver = async () => {
      calls++;
      return { env: {}, values: [] };
    };
    await runPlan(await twoStagePlan(), { executor: fake, redact: makeRedactor(), resolveStageCredentials: resolve });
    // Only the `publish` stage declares credentials → resolver called exactly once.
    expect(calls).toBe(1);
  });
});
