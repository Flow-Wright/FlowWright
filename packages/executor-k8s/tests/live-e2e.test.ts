import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IRStage, IRStep } from "@flowwright/core";
import type { StepRunContext, WorkspaceIo } from "@flowwright/runtime";
import { createKubeClient } from "../src/kube-client.js";
import { KubernetesExecutor } from "../src/kubernetes-executor.js";

// Opt-in: needs a reachable cluster (kind/minikube) able to pull alpine.
// Enable with FW_K8S_TEST=1; otherwise it's skipped.
// FW_K8S_TEST_WORKSPACE=emptyDir exercises the emptyDir fallback instead of a PVC.
const enabled = process.env.FW_K8S_TEST === "1";
const workspaceMode = process.env.FW_K8S_TEST_WORKSPACE === "emptyDir" ? ("emptyDir" as const) : ("pvc" as const);

describe.runIf(enabled)("KubernetesExecutor (live cluster)", () => {
  it(`seeds a ${workspaceMode} workspace, runs a step in a pod, and copies outputs back`, { timeout: 300_000 }, async () => {
    const client = createKubeClient({ namespace: process.env.FW_K8S_NAMESPACE ?? "default" });
    if (!(await client.canListPods())) {
      console.warn("FW_K8S_TEST=1 but no reachable cluster — skipping");
      return;
    }
    const exec = new KubernetesExecutor(client, { workspace: workspaceMode });
    const io: WorkspaceIo = { log: () => {}, signal: new AbortController().signal };
    const dir = mkdtempSync(join(tmpdir(), "fw-k8s-live-"));
    writeFileSync(join(dir, "input.txt"), "seed");
    const runId = `t${Date.now().toString(36)}`;
    const stage: IRStage = {
      id: "live",
      name: "Live",
      needs: [],
      container: "alpine:3.20",
      when: { kind: "always" },
      timeout: null,
      continueOnError: false,
      retries: 0,
      steps: [],
      produces: [],
      cacheKeys: [],
      dynamic: false,
    };
    const step: IRStep = { id: "live:0", shell: true, cmd: null, raw: "cat input.txt > output.txt && echo done", cwd: ".", env: {}, timeout: null };
    try {
      const mount = await exec.prepareWorkspace(runId, dir, io);
      const res = await exec.prepareStage(stage, io, { workspaceMount: mount, cwd: dir });
      const out: string[] = [];
      const ctx: StepRunContext = {
        cwd: dir,
        env: {},
        signal: new AbortController().signal,
        onOutput: (_s, c) => out.push(c),
        container: stage.container!,
        network: res.network!,
      };
      const result = await exec.run(step, ctx);
      await exec.finalizeStage(stage, res, io);
      await exec.finalizeWorkspace(runId, dir, mount, io);
      expect(result).toEqual({ status: "success", exitCode: 0 });
      expect(out.join("")).toContain("done");
      expect(readFileSync(join(dir, "output.txt"), "utf8")).toBe("seed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
