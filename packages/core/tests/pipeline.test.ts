import { describe, it, expect } from "vitest";
import { pipeline, stage, buildExecutionPlan, compilePipeline } from "../src/pipeline.js";
import { sh } from "../src/sh.js";
import { artifact, cache } from "../src/effects.js";
import { onBranch, onTag } from "../src/when.js";
import { validateExecutionPlan } from "../src/validate.js";

describe("when helpers", () => {
  it("onBranch / onTag build the declarative descriptors", () => {
    expect(onBranch("main")).toEqual({ kind: "branch", equals: "main" });
    expect(onTag("v*")).toEqual({ kind: "tag", matches: "v*" });
  });
});

describe("buildExecutionPlan — recording dry-run", () => {
  it("lowers a realistic pipeline into a valid IR", async () => {
    const def = pipeline({
      name: "web-app",
      stages: [
        stage("Install", async () => {
          await cache.restore("node_modules", { key: "node-k" });
          await sh`pnpm install --frozen-lockfile`;
          await cache.save("node_modules", { key: "node-k" });
        }),
        stage("Test", {
          needs: ["install"],
          run: async () => {
            await sh`pnpm test`;
          },
        }),
        stage("Build", {
          needs: ["test"],
          when: onBranch("main"),
          produces: ["dist"],
          run: async () => {
            await sh`pnpm build`;
            await artifact.upload("dist");
          },
        }),
      ],
    });

    const plan = await buildExecutionPlan(def);

    expect(plan.version).toBe(2);
    expect(plan.name).toBe("web-app");
    expect(plan.stages.map((s) => s.id)).toEqual(["install", "test", "build"]);

    const install = plan.stages[0]!;
    expect(install.steps).toEqual([
      { id: "install:0", shell: false, cmd: ["pnpm", "install", "--frozen-lockfile"], raw: null, cwd: ".", env: {}, timeout: null },
    ]);
    expect(install.cacheKeys).toEqual([
      { op: "restore", path: "node_modules", key: "node-k", resolvedKey: null },
      { op: "save", path: "node_modules", key: "node-k", resolvedKey: null },
    ]);
    expect(install.dynamic).toBe(false);

    const test = plan.stages[1]!;
    expect(test.needs).toEqual(["install"]);
    expect(test.steps[0]!.id).toBe("test:0");

    const build = plan.stages[2]!;
    expect(build.when).toEqual({ kind: "branch", equals: "main" });
    expect(build.produces).toEqual(["dist"]); // declared + artifact.upload, de-duped
    expect(build.steps[0]!.cmd).toEqual(["pnpm", "build"]);

    // round-trip: a freshly built plan must validate
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("fails the build when a stage body throws, naming the stage", async () => {
    const def = pipeline({
      name: "p",
      stages: [
        stage("Flaky", async () => {
          await sh`echo before`;
          throw new Error("boom");
        }),
      ],
    });
    // A half-recorded stage would run `echo before` and report success.
    await expect(buildExecutionPlan(def)).rejects.toThrow(/stage "Flaky" \(flaky\)[\s\S]*boom/);
  });

  it("fails the build when a post handler throws", async () => {
    const def = pipeline({
      name: "p",
      stages: [stage("Build", async () => void (await sh`echo hi`))],
      post: {
        always: () => {
          throw new Error("boom");
        },
      },
    });
    await expect(buildExecutionPlan(def)).rejects.toThrow(/post-always/);
  });

  it("slugs stage names and de-collides ids", async () => {
    const def = pipeline({
      name: "p",
      stages: [stage("My Stage", () => {}), stage("My Stage", () => {})],
    });
    const plan = await buildExecutionPlan(def);
    expect(plan.stages.map((s) => s.id)).toEqual(["my-stage", "my-stage-2"]);
  });

  it("supports an empty stage body", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "p", stages: [stage("Noop", () => {})] }));
    expect(plan.stages[0]!.steps).toEqual([]);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("carries a stage container into the IR", async () => {
    const plan = await buildExecutionPlan(
      pipeline({ name: "c", stages: [stage("Test", { container: "node:22", run: async () => void (await sh`echo hi`) })] }),
    );
    expect(plan.stages[0]!.container).toBe("node:22");
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("carries stage services into the IR (and omits an empty list)", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "s",
        stages: [
          stage("Test", { container: "node:22", services: [{ name: "db", image: "postgres:16", env: { POSTGRES_PASSWORD: "x" } }], run: async () => void (await sh`echo hi`) }),
          stage("Plain", { services: [], run: async () => void (await sh`echo hi`) }),
        ],
      }),
    );
    expect(plan.stages[0]!.services).toEqual([{ name: "db", image: "postgres:16", env: { POSTGRES_PASSWORD: "x" } }]);
    expect("services" in plan.stages[1]!).toBe(false);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("lowers stage credentials to env-binding references", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "c",
        stages: [
          stage("Publish", {
            credentials: ["npm-token", { id: "deploy-key", as: "secretText", env: "DEPLOY_TOKEN" }],
            run: async () => void (await sh`echo hi`),
          }),
        ],
      }),
    );
    expect(plan.stages[0]!.credentials).toEqual([
      { id: "npm-token", type: "secretText", binding: { kind: "env", name: "NPM_TOKEN" } },
      { id: "deploy-key", type: "secretText", binding: { kind: "env", name: "DEPLOY_TOKEN" } },
    ]);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });

  it("omits the credentials key for a stage that declares none (IR stability)", async () => {
    const plan = await buildExecutionPlan(pipeline({ name: "c", stages: [stage("Noop", () => {})] }));
    expect("credentials" in plan.stages[0]!).toBe(false);
  });

  it("lowers typed credential bindings", async () => {
    const plan = await buildExecutionPlan(
      pipeline({
        name: "c",
        stages: [
          stage("Deploy", {
            credentials: [
              { id: "kubeconfig", as: "secretFile", env: "KUBECONFIG" },
              { id: "deploy-ssh", as: "sshPrivateKey", env: "DEPLOY_KEY", passphraseEnv: "DEPLOY_KEY_PASS" },
              { id: "registry", as: "usernamePassword" },
            ],
            run: async () => void (await sh`echo deploy`),
          }),
        ],
      }),
    );
    expect(plan.stages[0]!.credentials).toEqual([
      { id: "kubeconfig", type: "secretFile", binding: { kind: "file", pathVar: "KUBECONFIG" } },
      { id: "deploy-ssh", type: "sshPrivateKey", binding: { kind: "sshKey", pathVar: "DEPLOY_KEY", passphraseEnv: "DEPLOY_KEY_PASS" } },
      { id: "registry", type: "usernamePassword", binding: { kind: "usernamePassword", userEnv: "REGISTRY_USERNAME", passEnv: "REGISTRY_PASSWORD" } },
    ]);
    expect(validateExecutionPlan(plan).ok).toBe(true);
  });
});

describe("compilePipeline — build + validate", () => {
  it("returns ok for a valid pipeline", async () => {
    const def = pipeline({
      name: "p",
      stages: [stage("A", () => {}), stage("B", { needs: ["a"], run: () => {} })],
    });
    expect((await compilePipeline(def)).ok).toBe(true);
  });

  it("catches a user-authored needs cycle", async () => {
    const def = pipeline({
      name: "p",
      stages: [
        stage("A", { needs: ["b"], run: () => {} }),
        stage("B", { needs: ["a"], run: () => {} }),
      ],
    });
    const r = await compilePipeline(def);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some((e) => e.code === "cycle")).toBe(true);
  });

  it("catches needs referencing an unknown stage", async () => {
    const def = pipeline({ name: "p", stages: [stage("A", { needs: ["ghost"], run: () => {} })] });
    const r = await compilePipeline(def);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some((e) => e.code === "unknown_need")).toBe(true);
  });
});
