/**
 * Turn the worker's resolved `docker` config into a ready executor + the
 * capability to advertise. Probes the daemon, resolves the `--user` mapping, and
 * logs into any configured private registries in an isolated `--config` dir so a
 * shared worker never touches the host's global docker auth.
 *
 * Returns `fatal` when `mode: required` can't be satisfied — the host exits.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DockerExecutor, isDockerAvailable } from "@flowwright/runtime";
import { resolveSecretRef } from "@flowwright/control-plane";
import type { DockerConfig } from "./config.js";

export interface DockerSetup {
  executor?: DockerExecutor;
  /** Capabilities to merge into the worker's advertised set (`["docker"]` or `[]`). */
  capabilities: string[];
  /** Set when `mode: required` can't be satisfied; the host logs it and exits. */
  fatal?: string;
}

/** Default the container user to the worker's own uid:gid on POSIX so container
 * writes into the bind-mounted workspace stay worker-owned (readable for cache
 * save / artifact collection / cleanup). Undefined on Windows (no uid concept). */
function defaultUser(): string | undefined {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  return uid !== undefined && gid !== undefined ? `${uid}:${gid}` : undefined;
}

export function setUpDocker(
  cfg: DockerConfig,
  dataDir: string,
  env: NodeJS.ProcessEnv,
  log: (event: string, msg: string) => void,
  probe: () => boolean = isDockerAvailable,
): DockerSetup {
  if (cfg.mode === "disabled") return { capabilities: [] };

  if (!probe()) {
    if (cfg.mode === "required") return { capabilities: [], fatal: "docker mode is 'required' but no Docker daemon is reachable" };
    log("docker", "no Docker daemon reachable — container stages fall back to host execution");
    return { capabilities: [] };
  }

  const user = cfg.user ?? defaultUser();
  let configDir: string | undefined;

  if (cfg.registries.length > 0) {
    configDir = join(dataDir, "docker-config");
    try {
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
    } catch {
      /* best-effort; login below surfaces a real failure */
    }
    for (const r of cfg.registries) {
      const pw = resolveSecretRef(r.password, env);
      if (!pw.ok) {
        const msg = `registry ${r.registry}: ${pw.error.error}`;
        if (cfg.mode === "required") return { capabilities: [], fatal: msg };
        log("docker", `skipping registry login — ${msg}`);
        continue;
      }
      const res = spawnSync("docker", ["--config", configDir, "login", r.registry, "-u", r.username, "--password-stdin"], { input: pw.value, encoding: "utf8" });
      if (res.status !== 0) {
        const msg = `registry ${r.registry} login failed (exit ${res.status ?? "signal"})`;
        if (cfg.mode === "required") return { capabilities: [], fatal: msg };
        log("docker", msg);
        continue;
      }
      log("docker", `logged in to registry ${r.registry}`);
    }
  }

  const executor = new DockerExecutor({
    ...(configDir !== undefined ? { configDir } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(cfg.pull !== undefined ? { pull: cfg.pull } : {}),
    ...(cfg.cpus !== undefined ? { cpus: cfg.cpus } : {}),
    ...(cfg.memory !== undefined ? { memory: cfg.memory } : {}),
    ...(cfg.network !== undefined ? { network: cfg.network } : {}),
    ...(cfg.host !== undefined ? { host: cfg.host } : {}),
    ...(cfg.context !== undefined ? { context: cfg.context } : {}),
  });
  const target = cfg.host ?? cfg.context ?? "local daemon";
  log("docker", `enabled (target=${target}, user=${user ?? "image-default"}, pull=${cfg.pull ?? "default"}) — advertising the 'docker' capability`);
  return { executor, capabilities: ["docker"] };
}
