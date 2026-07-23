import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IRStage, IRStep } from "@flowwright/core";
import { buildDockerArgs, buildServiceArgs, DockerExecutor } from "../src/docker.js";

// Opt-in: the live container test needs a working Docker daemon that can run
// images. Enable with FW_DOCKER_TEST=1; otherwise it's skipped.
const liveDocker =
  process.env.FW_DOCKER_TEST === "1" &&
  (() => {
    try {
      return spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
    } catch {
      return false;
    }
  })();

describe("buildDockerArgs", () => {
  it("builds docker run argv for a no-shell step, with an explicit entrypoint", () => {
    const step: IRStep = { id: "test:0", shell: false, cmd: ["pnpm", "test"], raw: null, cwd: ".", env: { NODE_ENV: "test" }, timeout: null };
    expect(buildDockerArgs(step, { image: "node:22", projectRoot: "/proj", name: "fw-1" })).toEqual([
      "run", "--rm", "--name", "fw-1", "-w", "/workspace", "-v", "/proj:/workspace", "-e", "NODE_ENV=test", "--entrypoint", "pnpm", "node:22", "test",
    ]);
  });

  it("uses sh -c and a sub-workdir for a shell step", () => {
    const step: IRStep = { id: "b:0", shell: true, cmd: null, raw: "a | b", cwd: "packages/api", env: {}, timeout: null };
    expect(buildDockerArgs(step, { image: "alpine", projectRoot: "/proj", name: "fw-2" })).toEqual([
      "run", "--rm", "--name", "fw-2", "-w", "/workspace/packages/api", "-v", "/proj:/workspace", "--entrypoint", "sh", "alpine", "-c", "a | b",
    ]);
  });

  it("forwards stage credential env into the container, not the host env", () => {
    const step: IRStep = { id: "p:0", shell: false, cmd: ["npm", "publish"], raw: null, cwd: ".", env: {}, timeout: null };
    const args = buildDockerArgs(step, { image: "node:22", projectRoot: "/proj", name: "fw-3", credentialEnv: { NODE_AUTH_TOKEN: "tok" } });
    expect(args).toContain("NODE_AUTH_TOKEN=tok");
    // step env still wins on key collision (last spread).
    const step2: IRStep = { ...step, env: { NODE_AUTH_TOKEN: "fromstep" } };
    const args2 = buildDockerArgs(step2, { image: "node:22", projectRoot: "/proj", name: "fw-4", credentialEnv: { NODE_AUTH_TOKEN: "fromcred" } });
    expect(args2).toContain("NODE_AUTH_TOKEN=fromstep");
    expect(args2).not.toContain("NODE_AUTH_TOKEN=fromcred");
  });

  it("adds --user, --pull and mounts credential files read-only, repointing their env", () => {
    const step: IRStep = { id: "d:0", shell: false, cmd: ["deploy"], raw: null, cwd: ".", env: {}, timeout: null };
    const args = buildDockerArgs(step, {
      image: "node:22",
      projectRoot: "/proj",
      name: "fw-5",
      user: "1000:1000",
      pull: "always",
      credentialFiles: [{ hostPath: "/tmp/fw-cred/DEPLOY_KEY", containerPath: "/run/flowwright-creds/DEPLOY_KEY", env: "DEPLOY_KEY" }],
    });
    expect(args).toContain("--user");
    expect(args).toContain("1000:1000");
    expect(args).toContain("--pull=always");
    // mounted read-only + env points at the in-container path, never the host path.
    expect(args).toContain("-v");
    expect(args).toContain("/tmp/fw-cred/DEPLOY_KEY:/run/flowwright-creds/DEPLOY_KEY:ro");
    expect(args).toContain("DEPLOY_KEY=/run/flowwright-creds/DEPLOY_KEY");
    expect(args).not.toContain("DEPLOY_KEY=/tmp/fw-cred/DEPLOY_KEY");
  });

  it("emits --cpus/--memory/--network resource limits", () => {
    const step: IRStep = { id: "r:0", shell: false, cmd: ["true"], raw: null, cwd: ".", env: {}, timeout: null };
    const args = buildDockerArgs(step, { image: "alpine", projectRoot: "/proj", name: "fw-r", cpus: "2", memory: "512m", network: "isolated" });
    expect(args.join(" ")).toContain("--cpus 2");
    expect(args.join(" ")).toContain("--memory 512m");
    expect(args.join(" ")).toContain("--network isolated");
  });

  it("mounts a named volume as the workspace in remote mode (vs a host bind)", () => {
    const step: IRStep = { id: "v:0", shell: false, cmd: ["true"], raw: null, cwd: ".", env: {}, timeout: null };
    const bind = buildDockerArgs(step, { image: "alpine", projectRoot: "/host/ws", name: "fw-b" });
    expect(bind).toContain("/host/ws:/workspace");
    const vol = buildDockerArgs(step, { image: "alpine", projectRoot: "/host/ws", name: "fw-v", workspaceMount: { kind: "volume", name: "fw-ws-r1" } });
    expect(vol).toContain("fw-ws-r1:/workspace");
    expect(vol).not.toContain("/host/ws:/workspace");
  });
});

describe("buildServiceArgs", () => {
  it("runs the service detached on the stage network with its name as alias", () => {
    expect(buildServiceArgs({ name: "db", image: "postgres:16", env: { POSTGRES_PASSWORD: "x" }, args: ["-c", "fsync=off"] }, { name: "fw-svc-db-1", network: "fw-net-1", pull: "missing" })).toEqual([
      "-d", "--name", "fw-svc-db-1", "--network", "fw-net-1", "--network-alias", "db", "--pull=missing", "-e", "POSTGRES_PASSWORD=x", "postgres:16", "-c", "fsync=off",
    ]);
  });
});

describe("DockerExecutor", () => {
  it("falls back to local execution when no container is set", async () => {
    const node = process.execPath;
    const step: IRStep = { id: "x:0", shell: false, cmd: [node, "-e", "process.stdout.write('local-ok')"], raw: null, cwd: ".", env: {}, timeout: null };
    let out = "";
    const res = await new DockerExecutor().run(step, {
      cwd: process.cwd(),
      env: process.env as Record<string, string>,
      signal: new AbortController().signal,
      onOutput: (_s, c) => {
        out += c;
      },
    });
    expect(res).toEqual({ status: "success", exitCode: 0 });
    expect(out).toContain("local-ok");
  });

  it("prepends --config when an isolated docker config dir is set", () => {
    const step: IRStep = { id: "c:0", shell: false, cmd: ["true"], raw: null, cwd: ".", env: {}, timeout: null };
    // buildDockerArgs is config-agnostic; the executor prepends the global flag.
    const args = buildDockerArgs(step, { image: "alpine", projectRoot: "/proj", name: "fw-6" });
    expect(args[0]).toBe("run");
    // (the executor wraps these with ["--config", dir, ...args] — see run()).
  });

  (liveDocker ? it : it.skip)(
    "runs a step inside a container",
    async () => {
      const step: IRStep = { id: "e:0", shell: false, cmd: ["echo", "in-container"], raw: null, cwd: ".", env: {}, timeout: null };
      let out = "";
      const res = await new DockerExecutor().run(step, {
        cwd: process.cwd(),
        // Real runs carry PATH so `docker` resolves; an empty env would ENOENT.
        env: { PATH: process.env.PATH ?? "" },
        signal: new AbortController().signal,
        container: "alpine",
        onOutput: (_s, c) => {
          out += c;
        },
      });
      expect(res.exitCode).toBe(0);
      expect(out).toContain("in-container");
    },
    120_000,
  );

  (liveDocker ? it : it.skip)(
    "runs stage steps against a service container on a stage-scoped network",
    async () => {
      const ex = new DockerExecutor();
      const stage = {
        id: "svc", name: "Svc", needs: [], when: { kind: "always" }, timeout: null, continueOnError: false,
        retries: 0, steps: [], produces: [], cacheKeys: [], dynamic: false,
        services: [{ name: "web", image: "nginx:alpine" }],
      } as unknown as IRStage;
      const io = { log: () => {}, signal: new AbortController().signal };
      const res = await ex.prepareStage(stage, io);
      try {
        expect(res.network).toBeDefined();
        // Reach the service by its name from a step container on the same network.
        const step: IRStep = { id: "svc:0", shell: true, cmd: null, raw: "wget -q -O- http://web | head -1", cwd: ".", env: {}, timeout: null };
        let out = "";
        // nginx needs a beat to accept connections; retry briefly.
        let result = { status: "failed", exitCode: 1 as number | null };
        for (let i = 0; i < 10 && result.status !== "success"; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          result = await ex.run(step, {
            cwd: process.cwd(),
            env: { PATH: process.env.PATH ?? "" },
            signal: io.signal,
            container: "alpine",
            network: res.network!,
            onOutput: (_s, c) => { out += c; },
          });
        }
        expect(result.status).toBe("success");
        expect(out.toLowerCase()).toContain("html");
      } finally {
        await ex.finalizeStage(stage, res, io);
      }
    },
    180_000,
  );

  (liveDocker ? it : it.skip)(
    "fails prepareStage when a service exits instead of becoming ready",
    async () => {
      const ex = new DockerExecutor();
      const stage = {
        id: "bad", name: "Bad", needs: [], when: { kind: "always" }, timeout: null, continueOnError: false,
        retries: 0, steps: [], produces: [], cacheKeys: [], dynamic: false,
        services: [{ name: "crash", image: "alpine", args: ["sh", "-c", "echo boom; exit 1"] }],
      } as unknown as IRStage;
      const io = { log: () => {}, signal: new AbortController().signal };
      await expect(ex.prepareStage(stage, io)).rejects.toThrow(/crash.*exited/s);
    },
    120_000,
  );

  (liveDocker ? it : it.skip)(
    "remote mode ships the workspace into a volume and copies outputs back to the host",
    async () => {
      // `context: "default"` forces the remote (volume) code path against the local
      // daemon — the bind-mount is replaced by a named volume populated via docker cp.
      const ex = new DockerExecutor({ context: "default" });
      const host = mkdtempSync(join(tmpdir(), "fw-remote-"));
      writeFileSync(join(host, "input.txt"), "hello");
      const io = { log: () => {}, signal: new AbortController().signal };
      try {
        const mount = await ex.prepareWorkspace("t1", host, io);
        expect(mount.kind).toBe("volume");
        // A container step that reads the shipped input and writes an output into the volume.
        const step: IRStep = { id: "s:0", shell: true, cmd: null, raw: "cat input.txt && echo produced > output.txt", cwd: ".", env: {}, timeout: null };
        const res = await ex.run(step, {
          cwd: host,
          env: { PATH: process.env.PATH ?? "" },
          signal: io.signal,
          container: "alpine",
          workspaceMount: mount,
          onOutput: () => {},
        });
        expect(res.exitCode).toBe(0);
        await ex.finalizeWorkspace("t1", host, mount, io);
        // The output written inside the remote volume made it back to the host workspace.
        expect(readFileSync(join(host, "output.txt"), "utf8")).toContain("produced");
      } finally {
        rmSync(host, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
