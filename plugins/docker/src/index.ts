/**
 * @flowwright/plugin-docker — Docker image build/push stages.
 *
 * Typed, composable stage builders for building and publishing container images:
 * registry login (with credentials), labels, multi-platform builds via
 * BuildKit/buildx, and digest output. Compose `dockerStages(...)` into a pipeline
 * (wrap it in `group("img", …)` to namespace the ids).
 *
 * import { dockerStages } from "@flowwright/plugin-docker";
 * export default pipeline({ name: "api", stages: [...dockerStages({ image: "acme/api", push: true })] });
 *
 */
import { stage, sh, artifact } from "@flowwright/core";
import type { StageDefinition } from "@flowwright/core";

/** Registry login for the {@link DockerImageOptions.login} stage. */
export interface DockerLoginOptions {
  /** Credential id to bind (as username/password). Default `"docker-registry"`. */
  credential?: string;
  /** Registry to log in to, e.g. `ghcr.io`. Omit for Docker Hub. */
  registry?: string;
}

export interface DockerImageOptions {
  /** Image name, e.g. `acme/api` (include the registry host if not Docker Hub). */
  image: string;
  /** Tag. Default `"latest"`. */
  tag?: string;
  /** Additional tags (each becomes another `-t <image>:<tag>`); pushed too on classic builds. */
  extraTags?: string[];
  /** Build context. Default `"."`. */
  context?: string;
  /** Dockerfile path. Default `"Dockerfile"`. */
  dockerfile?: string;
  /** `--build-arg` key/value pairs. */
  buildArgs?: Record<string, string>;
  /** `--label` key/value pairs. */
  labels?: Record<string, string>;
  /** `--platform` targets, e.g. `["linux/amd64","linux/arm64"]`. Implies buildx. */
  platforms?: string[];
  /** Multi-stage build target (`--target`). */
  target?: string;
  /** Always attempt to pull newer base images (`--pull`). */
  pull?: boolean;
  /** buildx cache source (`--cache-from`), e.g. `type=registry,ref=acme/api:cache`. Implies buildx. */
  cacheFrom?: string;
  /** buildx cache destination (`--cache-to`). Implies buildx. */
  cacheTo?: string;
  /** Use `docker buildx build`. Auto-enabled when {@link platforms} is set. */
  buildx?: boolean;
  /** Also push the image after building. Default `false`. */
  push?: boolean;
  /** Add a `docker login` stage before the build. `true` uses defaults. */
  login?: boolean | DockerLoginOptions;
  /**
   * Write the built image id to a file (`--iidfile`) and upload it as an
   * artifact. `true` uses `"image.digest"`; a string sets the path.
   */
  digest?: boolean | string;
  /** Dependencies for the build stage. */
  needs?: string[];
}

/** Build (optionally login → build → push) a Docker image. */
export function dockerStages(options: DockerImageOptions): StageDefinition[] {
  const tag = options.tag ?? "latest";
  const context = options.context ?? ".";
  const dockerfile = options.dockerfile ?? "Dockerfile";
  const ref = `${options.image}:${tag}`;
  const refs = [ref, ...(options.extraTags ?? []).map((t) => `${options.image}:${t}`)];
  const platforms = options.platforms ?? [];
  const useBuildx = options.buildx === true || platforms.length > 0 || options.cacheFrom !== undefined || options.cacheTo !== undefined;
  const digestFile = options.digest === undefined || options.digest === false ? null : options.digest === true ? "image.digest" : options.digest;

  const stages: StageDefinition[] = [];
  const hasLogin = options.login !== undefined && options.login !== false;

  if (hasLogin) {
    const login: DockerLoginOptions = typeof options.login === "object" ? options.login : {};
    const registry = login.registry !== undefined ? ` ${login.registry}` : "";
    stages.push(
      stage("Docker Login", {
        id: "docker-login",
        // Login heads the chain, so it takes the caller's needs — otherwise it sits
        // at the graph root and can run before whatever sets up its credentials.
        ...(options.needs !== undefined ? { needs: options.needs } : {}),
        credentials: [{ id: login.credential ?? "docker-registry", as: "usernamePassword", usernameEnv: "DOCKER_USERNAME", passwordEnv: "DOCKER_PASSWORD" }],
        run: async () => {
          await sh.raw(`echo "$DOCKER_PASSWORD" | docker login --username "$DOCKER_USERNAME" --password-stdin${registry}`);
        },
      }),
    );
  }

  const label = Object.entries(options.labels ?? {}).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  const buildArg = Object.entries(options.buildArgs ?? {}).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]);
  const platformArg = platforms.length > 0 ? ["--platform", platforms.join(",")] : [];
  const digestArg = digestFile !== null ? ["--iidfile", digestFile] : [];
  // Multi-platform images can't `--load` into the local daemon; buildx pushes them directly.
  const output = useBuildx ? (options.push === true ? ["--push"] : platforms.length > 1 ? [] : ["--load"]) : [];
  const argv = [
    ...(useBuildx ? ["docker", "buildx", "build"] : ["docker", "build"]),
    ...refs.flatMap((r) => ["-t", r]),
    "-f", dockerfile,
    ...(options.target !== undefined ? ["--target", options.target] : []),
    ...(options.pull === true ? ["--pull"] : []),
    ...(options.cacheFrom !== undefined ? ["--cache-from", options.cacheFrom] : []),
    ...(options.cacheTo !== undefined ? ["--cache-to", options.cacheTo] : []),
    ...label,
    ...buildArg,
    ...platformArg,
    ...digestArg,
    ...output,
    context,
  ];

  stages.push(
    stage("Docker Build", {
      // Login already carries the caller's needs, so depending on it is enough.
      needs: hasLogin ? ["docker-login"] : (options.needs ?? []),
      id: "docker-build",
      ...(digestFile !== null ? { produces: [digestFile] } : {}),
      run: async () => {
        await sh(argv);
        if (digestFile !== null) await artifact.upload(digestFile);
      },
    }),
  );

  // Classic build needs a separate push; buildx already pushed via `--push`.
  if (options.push === true && !useBuildx) {
    stages.push(
      stage("Docker Push", {
        id: "docker-push",
        needs: ["docker-build"],
        run: async () => {
          for (const r of refs) await sh(["docker", "push", r]);
        },
      }),
    );
  }

  return stages;
}

/**
 * Just the build stage, for composition.
 *
 * `push` and `login` are not accepted: they exist to produce the other two stages,
 * and silently dropping them would hand back a build that cannot publish — with
 * buildx, `push` also changes the build argv itself. Use {@link dockerStages} when
 * you need them. The runtime check backs up the type: `flow validate` executes
 * `pipeline.ts` through tsx without typechecking it.
 */
export function dockerBuild(options: Omit<DockerImageOptions, "push" | "login">): StageDefinition {
  const o = options as DockerImageOptions;
  if (o.push !== undefined || o.login !== undefined) {
    throw new Error("dockerBuild: push/login are not supported here — use dockerStages()");
  }
  return dockerStages({ ...options, push: false, login: false }).find((s) => s.id === "docker-build")!;
}
