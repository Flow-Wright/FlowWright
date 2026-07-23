import { describe, it, expect } from "vitest";
import { pipeline, stage, sh, buildExecutionPlan, onBranch, type IRStep } from "@flowwright/core";
import { runPlan } from "../src/run.js";
import { LocalShellExecutor, type StepExecutor, type StepRunContext, type StepRunResult } from "../src/executor.js";
import { FakeExecutor, drive } from "../src/testing.js";

const linear = () =>
  buildExecutionPlan(
    pipeline({
      name: "app",
      stages: [
        stage("Install", async () => {
          await sh`echo install`;
        }),
        stage("Test", { needs: ["install"], run: async () => void (await sh`echo test`) }),
        stage("Build", { needs: ["test"], run: async () => void (await sh`echo build`) }),
      ],
    }),
  );

describe("runPlan — orchestration (fake executor)", () => {
  it("runs stages in needs order and succeeds", async () => {
    const fake = new FakeExecutor();
    const { res, events, types } = await drive(await linear(), { executor: fake });

    expect(res).toEqual({ status: "success", exitCode: 0 });
    expect(fake.ran).toEqual(["install:0", "test:0", "build:0"]);
    expect(types[0]).toBe("run.started");
    expect(types.at(-1)).toBe("run.finished");
    expect(events.filter((e) => e.type === "stage.started").map((e) => (e as { stageId: string }).stageId)).toEqual([
      "install",
      "test",
      "build",
    ]);
  });

  it("topologically orders stages declared out of dependency order", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "x",
        stages: [
          stage("Build", { needs: ["test"], run: async () => void (await sh`echo b`) }),
          stage("Test", { needs: ["install"], run: async () => void (await sh`echo t`) }),
          stage("Install", async () => void (await sh`echo i`)),
        ],
      }),
    );
    const fake = new FakeExecutor();
    await drive(plan, { executor: fake });
    expect(fake.ran).toEqual(["install:0", "test:0", "build:0"]);
  });

  it("fails fast: a failed stage stops the run and skips dependents", async () => {
    const fake = new FakeExecutor((s) => (s.id === "test:0" ? { status: "failed", exitCode: 2 } : { status: "success", exitCode: 0 }));
    const { res, events } = await drive(await linear(), { executor: fake });

    expect(res).toEqual({ status: "failed", exitCode: 2 });
    expect(fake.ran).toEqual(["install:0", "test:0"]); // build never ran
    const skipped = events.find((e) => e.type === "stage.skipped");
    expect(skipped).toMatchObject({ type: "stage.skipped", stageId: "build", reason: "upstream-failed" });
  });

  it("continueOnError keeps the run green and proceeds", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "app",
        stages: [
          stage("Install", async () => void (await sh`echo i`)),
          stage("Test", { needs: ["install"], continueOnError: true, run: async () => void (await sh`echo t`) }),
          stage("Build", { needs: ["test"], run: async () => void (await sh`echo b`) }),
        ],
      }),
    );
    const fake = new FakeExecutor((s) => (s.id === "test:0" ? { status: "failed", exitCode: 1 } : { status: "success", exitCode: 0 }));
    const { res } = await drive(plan, { executor: fake });
    expect(res.status).toBe("success");
    expect(fake.ran).toContain("build:0");
  });

  it("fails a service-declaring stage closed when the executor has no prepareStage", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "svc",
        stages: [stage("Test", { services: [{ name: "db", image: "postgres:16" }], run: async () => void (await sh`echo t`) })],
      }),
    );
    const fake = new FakeExecutor();
    const { res, events } = await drive(plan, { executor: fake });
    expect(res.status).toBe("failed");
    expect(fake.ran).toEqual([]); // steps never ran without their services
    const line = events.find((e) => e.type === "step.output");
    expect(line).toMatchObject({ stepId: "test:services" });
  });

  it("starts services before the steps and tears them down after, threading the network", async () => {
    const calls: string[] = [];
    const networks: (string | undefined)[] = [];
    class ServiceExecutor extends FakeExecutor {
      override run(step: IRStep, ctx: StepRunContext): Promise<StepRunResult> {
        calls.push(`run:${step.id}`);
        networks.push(ctx.network);
        return super.run(step, ctx);
      }
      prepareStage = async () => {
        calls.push("prepare");
        return { network: "fw-net-test", serviceIds: ["svc-1"] };
      };
      finalizeStage = async () => {
        calls.push("finalize");
      };
    }
    const plan = await buildExecutionPlan(
      pipeline({
        name: "svc",
        stages: [stage("Test", { container: "node:22", services: [{ name: "db", image: "postgres:16" }], run: async () => void (await sh`echo t`) })],
      }),
    );
    const { res } = await drive(plan, { executor: new ServiceExecutor() });
    expect(res.status).toBe("success");
    expect(calls).toEqual(["prepare", "run:test:0", "finalize"]);
    expect(networks).toEqual(["fw-net-test"]);
  });

  it("evaluates declarative when against git context", async () => {
    const mk = () =>
      buildExecutionPlan(
        pipeline({
          name: "app",
          stages: [
            stage("Install", async () => void (await sh`echo i`)),
            stage("Deploy", { needs: ["install"], when: onBranch("main"), run: async () => void (await sh`echo d`) }),
          ],
        }),
      );

    const onFeature = new FakeExecutor();
    const skip = await drive(await mk(), { executor: onFeature, git: { branch: "feature" } });
    expect(onFeature.ran).toEqual(["install:0"]);
    expect(skip.events.find((e) => e.type === "stage.skipped")).toMatchObject({ stageId: "deploy", reason: "when" });

    const onMain = new FakeExecutor();
    await drive(await mk(), { executor: onMain, git: { branch: "main" } });
    expect(onMain.ran).toEqual(["install:0", "deploy:0"]);
  });

  it("retries a failing stage and reports the attempt count", async () => {
    const plan = await buildExecutionPlan(
      pipeline({ name: "app", stages: [stage("Flaky", { retries: 1, run: async () => void (await sh`echo f`) })] }),
    );
    let calls = 0;
    const fake = new FakeExecutor(() => (calls++ === 0 ? { status: "failed", exitCode: 1 } : { status: "success", exitCode: 0 }));
    const { res, events } = await drive(plan, { executor: fake });
    expect(res.status).toBe("success");
    const finished = events.find((e) => e.type === "stage.finished");
    expect(finished).toMatchObject({ status: "success", attempts: 2 });
  });

  it("applies the output redactor before emitting", async () => {
    const fake = new FakeExecutor();
    const { events } = await drive(await linear(), { executor: fake, redact: (t) => t.toUpperCase() });
    const out = events.find((e) => e.type === "step.output") as { chunk: string } | undefined;
    expect(out?.chunk).toMatch(/^\[\d{2}:\d{2}:\d{2}\] \+ INSTALL:0\n$/);
  });

  it("cancels cleanly when the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const fake = new FakeExecutor();
    const { res, events } = await drive(await linear(), { executor: fake, signal: ac.signal });
    expect(res).toEqual({ status: "cancelled", exitCode: 130 });
    expect(fake.ran).toEqual([]);
    expect(events.filter((e) => e.type === "stage.skipped").every((e) => (e as { reason: string }).reason === "cancelled")).toBe(true);
  });
});

/** Tracks concurrency: counts active steps and the high-water mark. */
class TrackingExecutor implements StepExecutor {
  active = 0;
  maxActive = 0;
  readonly started: string[] = [];
  constructor(private readonly shouldFail: (id: string) => boolean = () => false) {}
  async run(step: IRStep, _ctx: StepRunContext): Promise<StepRunResult> {
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    this.started.push(step.id);
    await new Promise((r) => setTimeout(r, 15));
    this.active--;
    return this.shouldFail(step.id) ? { status: "failed", exitCode: 1 } : { status: "success", exitCode: 0 };
  }
}

const diamond = () =>
  buildExecutionPlan(
    pipeline({
      name: "d",
      stages: [
        stage("A", async () => void (await sh`echo a`)),
        stage("B", { needs: ["a"], run: async () => void (await sh`echo b`) }),
        stage("C", { needs: ["a"], run: async () => void (await sh`echo c`) }),
        stage("D", { needs: ["b", "c"], run: async () => void (await sh`echo d`) }),
      ],
    }),
  );

describe("runPlan — parallel scheduling over the DAG", () => {
  it("runs independent stages concurrently up to the limit", async () => {
    const ex = new TrackingExecutor();
    const { res } = await drive(await diamond(), { executor: ex, concurrency: 2 });
    expect(res.status).toBe("success");
    expect(ex.maxActive).toBe(2); // B and C overlap
    expect(ex.started[0]).toBe("a:0");
    expect(ex.started.at(-1)).toBe("d:0");
  });

  it("stays sequential by default (concurrency 1)", async () => {
    const ex = new TrackingExecutor();
    await drive(await diamond(), { executor: ex });
    expect(ex.maxActive).toBe(1);
    expect(ex.started).toEqual(["a:0", "b:0", "c:0", "d:0"]);
  });

  it("respects needs ordering under high concurrency", async () => {
    const ex = new TrackingExecutor();
    await drive(await diamond(), { executor: ex, concurrency: 4 });
    const idx = (id: string) => ex.started.indexOf(id);
    expect(idx("a:0")).toBeLessThan(idx("b:0"));
    expect(idx("a:0")).toBeLessThan(idx("c:0"));
    expect(idx("b:0")).toBeLessThan(idx("d:0"));
    expect(idx("c:0")).toBeLessThan(idx("d:0"));
  });

  it("fails fast in parallel: a failed stage blocks dependents", async () => {
    const ex = new TrackingExecutor((id) => id === "a:0");
    const { res, events } = await drive(await diamond(), { executor: ex, concurrency: 2 });
    expect(res.status).toBe("failed");
    expect(ex.started).toEqual(["a:0"]);
    const skipped = events.filter((e) => e.type === "stage.skipped").map((e) => (e as { stageId: string }).stageId);
    expect(skipped).toEqual(expect.arrayContaining(["b", "c", "d"]));
  });

  it("runs two independent chains in parallel", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "x",
        stages: [
          stage("A1", async () => void (await sh`echo a1`)),
          stage("A2", { needs: ["a1"], run: async () => void (await sh`echo a2`) }),
          stage("B1", async () => void (await sh`echo b1`)),
          stage("B2", { needs: ["b1"], run: async () => void (await sh`echo b2`) }),
        ],
      }),
    );
    const ex = new TrackingExecutor();
    await drive(plan, { executor: ex, concurrency: 2 });
    expect(ex.maxActive).toBe(2); // A1 and B1 overlap
  });
});

describe("runPlan — LocalShellExecutor (integration)", () => {
  const node = process.execPath;
  const env = process.env as Record<string, string>;

  it("runs a real command and streams its output", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "i",
        stages: [stage("Say", async () => void (await sh([node, "-e", "process.stdout.write('hello-ff')"])))],
      }),
    );
    const out: string[] = [];
    const res = await runPlan(plan, {
      executor: new LocalShellExecutor(),
      cwd: process.cwd(),
      env,
      emit: (e) => {
        if (e.type === "step.output") out.push(e.chunk);
      },
    });
    expect(res.exitCode).toBe(0);
    expect(out.join("")).toContain("hello-ff");
  });

  it("propagates a non-zero exit code", async () => {
    const plan = await buildExecutionPlan(
      pipeline({ name: "i", stages: [stage("Boom", async () => void (await sh([node, "-e", "process.exit(3)"])))] }),
    );
    const res = await runPlan(plan, { executor: new LocalShellExecutor(), cwd: process.cwd(), env });
    expect(res).toEqual({ status: "failed", exitCode: 3 });
  });

  it("enforces a step timeout", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "i",
        stages: [stage("Slow", async () => void (await sh([node, "-e", "setTimeout(() => {}, 30000)"], { timeout: "150ms" })))],
      }),
    );
    const res = await runPlan(plan, { executor: new LocalShellExecutor(), cwd: process.cwd(), env });
    expect(res.status).toBe("failed");
  });

  it("cancels a running step on abort", async () => {
    const ac = new AbortController();
    const plan = await buildExecutionPlan(
      pipeline({ name: "i", stages: [stage("Sleep", async () => void (await sh([node, "-e", "setTimeout(() => {}, 30000)"])))] }),
    );
    const p = runPlan(plan, { executor: new LocalShellExecutor(), cwd: process.cwd(), env, signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    const res = await p;
    expect(res).toEqual({ status: "cancelled", exitCode: 130 });
  });
});
