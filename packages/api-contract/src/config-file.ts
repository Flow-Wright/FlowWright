/**
 * Configuration-as-code: the schema for the server's YAML/JSON config file
 * (`flowwright.server.yaml`) and the worker's (`flowwright.worker.yaml`). This is
 * the structural contract only — reading the file, parsing YAML, resolving secret
 * references, and merging over the environment all live in the server's
 * config-loader (it owns `node:fs`); api-contract stays framework- and IO-free.
 *
 * Two rules shape the schema:
 * - **Secrets are never committed as literals.** Every secret position is a
 * {@link SecretRef} (`{ fromEnv }` / `{ fromFile }`), so a plain string in a
 * secret field fails validation by construction.
 * - **The `operational` section mirrors {@link UpdateConfigRequestSchema}** so the
 * loader can hand it to the same apply path the `PATCH /api/config` route uses.
 */
import { z } from "zod";
import { fail, ok, type Result } from "./errors.js";
import { UiLocaleSchema } from "./locales.js";
import { normalizeNoProxy, parseProxyUrl } from "./outbound-proxy-validate.js";

/** A reference to a secret value resolved at load time — never the value itself. */
export const SecretRefSchema = z.union([
  z.object({ fromEnv: z.string().min(1, "fromEnv must name an environment variable") }),
  z.object({ fromFile: z.string().min(1, "fromFile must be a path") }),
]);
export type SecretRef = z.infer<typeof SecretRefSchema>;

const LogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
const RoleSchema = z.enum(["admin", "member", "viewer"]);
/** The app's colour theme. `system` follows the viewer's OS preference. */
const ThemeModeSchema = z.enum(["light", "dark", "system"]);

/** Per-window rate limit, or `off`/`null` to disable. */
const RateLimitFileSchema = z.union([
  z.object({ limit: z.number().int().positive(), windowMs: z.number().int().positive() }),
  z.literal("off"),
  z.null(),
]);

/** Live-reconfigurable knobs. Same shape the `PATCH /api/config` route accepts,
 * except `rateLimit` also takes the friendly `off` string. */
export const OperationalConfigSchema = z.object({
  logLevel: LogLevelSchema.optional(),
  concurrency: z.number().int().nonnegative().optional(),
  rateLimit: RateLimitFileSchema.optional(),
  retention: z
    .object({
      artifactQuotaBytes: z.number().int().nonnegative().nullable().optional(),
      keepPerProject: z.number().int().nonnegative().nullable().optional(),
      maxAgeDays: z.number().int().nonnegative().nullable().optional(),
    })
    .optional(),
  /** Web UI appearance. `defaultTheme` seeds every user's theme; `enforceTheme`
   * locks it so users can't override it locally. */
  ui: z
    .object({
      defaultTheme: ThemeModeSchema.optional(),
      enforceTheme: z.boolean().optional(),
      defaultLocale: UiLocaleSchema.optional(),
      defaultTimezone: z.string().optional(),
    })
    .optional(),
});
export type OperationalConfig = z.infer<typeof OperationalConfigSchema>;

/** A declarative project. Keyed by `name` for reconciliation (project ids are
 * server-generated, so the name is the stable identity in the file). */
const ProjectSpecSchema = z.object({
  name: z.string().refine((v) => v.trim() !== "", "name is required"),
  repo: z.string().refine((v) => v.trim() !== "", "repo is required"),
  branch: z.string().optional(),
  file: z.string().optional(),
  setup: z.string().optional(),
  schedule: z.string().optional(),
  archived: z.boolean().optional(),
  /** Worker routing: `labels` → required labels, `capabilities` → required
   * capabilities, `preferredLabels` → soft affinity. */
  worker: z.object({ labels: z.array(z.string().min(1)).optional(), capabilities: z.array(z.string().min(1)).optional(), preferredLabels: z.array(z.string().min(1)).optional() }).optional(),
  /** Scheduling: default run priority and the simultaneous-run cap. */
  priority: z.number().int().optional(),
  maxConcurrency: z.number().int().positive().nullable().optional(),
});
export type ProjectSpec = z.infer<typeof ProjectSpecSchema>;

/** A declarative user. Passwords and tokens cannot be declared; a created user
 * receives one-time credentials logged like the bootstrap admin. */
const UserSpecSchema = z.object({
  name: z.string().refine((v) => v.trim() !== "", "name is required"),
  role: RoleSchema.optional(),
  /** `human` (default) or `service` — a password-less, token-only automation identity. */
  kind: z.enum(["human", "service"]).optional(),
});
export type UserSpec = z.infer<typeof UserSpecSchema>;

/** A declarative server-owned worker identity. Keyed by `name`. The token
 * is a secret reference (never a literal); a worker presenting it earns the
 * `trustedLabels` the server grants here. */
const WorkerIdentitySpecSchema = z.object({
  name: z.string().refine((v) => v.trim() !== "", "name is required"),
  /** Enrollment token via `{ fromEnv }` / `{ fromFile }` — never a literal. */
  token: SecretRefSchema,
  /** Labels the server vouches for; privileged gates match these only. */
  trustedLabels: z.array(z.string().min(1)).optional(),
});
export type WorkerIdentitySpec = z.infer<typeof WorkerIdentitySpecSchema>;

/** External credential providers. Provider secrets use indirection. */
export const CredentialProvidersSchema = z.object({
  vault: z
    .object({
      address: z.string().min(1, "vault address is required"),
      /** Vault token via `{ fromEnv }` / `{ fromFile }` — never a literal. */
      token: SecretRefSchema,
      namespace: z.string().optional(),
      /** KV v2 mount; defaults to `secret`. */
      mount: z.string().optional(),
    })
    .optional(),
});
export type CredentialProvidersConfig = z.infer<typeof CredentialProvidersSchema>;

// Source-control provider *app* registration (GitHub App / GitLab OAuth app) is
// NOT config-as-code: it is an admin-managed, DB-backed resource  edited
// through the admin UI / `PUT /api/admin/source-control/providers`, so the provider
// registry is built from the DB and rebuilt at runtime. There is deliberately no
// `security.sourceControl` config-file block — the UI is the single source of truth.

/** Database backend. Absent → the local SQLite store. When `url` is
 * given, the PostgreSQL store is used. The URL is a {@link SecretRef} (never a
 * literal — it carries a password). Changing it needs a restart. */
export const DatabaseConfigSchema = z.object({
  url: SecretRefSchema,
  /** Max pooled connections (default 10). */
  poolMax: z.number().int().positive().optional(),
  /** Per-statement timeout in ms (default 30000). */
  statementTimeoutMs: z.number().int().positive().optional(),
});
export type DatabaseConfig = z.infer<typeof DatabaseConfigSchema>;

/** Artifact storage backend. Absent → local filesystem under the data
 * dir. With `s3`, collected artifacts go to an S3-compatible object store, so a
 * worker on another host can store outputs the server can serve. Keys/secrets are
 * {@link SecretRef}s (never literals); omit them to use the AWS default credential
 * chain (env / profile / IAM role). Restart-required. */
export const ArtifactsConfigSchema = z.object({
  s3: z.object({
    bucket: z.string().min(1, "s3 bucket is required"),
    endpoint: z.string().optional(),
    region: z.string().optional(),
    forcePathStyle: z.boolean().optional(),
    prefix: z.string().optional(),
    accessKeyId: SecretRefSchema.optional(),
    secretAccessKey: SecretRefSchema.optional(),
  }),
});
export type ArtifactsConfig = z.infer<typeof ArtifactsConfigSchema>;

/** Shared refinement: valid proxy `url` and `noProxy`, and username⊕password
 * both-or-neither. `password` stays a {@link SecretRef} (never a literal). */
function refineProxyFields(
  v: { url?: string | undefined; username?: string | undefined; password?: unknown; noProxy?: string[] | undefined },
  ctx: z.RefinementCtx,
): void {
  if (v.url !== undefined) {
    const u = parseProxyUrl(v.url);
    if (!u.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["url"], message: u.error.error });
  }
  if (v.noProxy !== undefined) {
    const n = normalizeNoProxy(v.noProxy);
    if (!n.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["noProxy"], message: n.error.error });
  }
  const hasUser = v.username !== undefined && v.username !== "";
  const hasPass = v.password !== undefined;
  if (hasUser !== hasPass)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["password"], message: "username and password must be set together" });
}

/** Fleet-default outbound proxy for FlowWright-owned HTTP(S) traffic.
 * Off by default; `password` is a {@link SecretRef}. File-authoritative over UI. */
export const OutboundProxyFileSchema = z
  .object({
    enabled: z.boolean().optional(),
    url: z.string().optional(),
    username: z.string().optional(),
    password: SecretRefSchema.optional(),
    noProxy: z.array(z.string()).optional(),
  })
  .superRefine(refineProxyFields);
export type OutboundProxyFileConfig = z.infer<typeof OutboundProxyFileSchema>;

export const ServerConfigFileSchema = z.object({
  infra: z
    .object({
      port: z.number().int().positive().optional(),
      /** Public base URL of this control plane. Provider webhook
       * and OAuth-callback URLs derive from this — never from request headers.
       * Must be an absolute http(s) URL; validated against SSRF-unsafe hosts at load. */
      externalBaseUrl: z.string().url().optional(),
      /** Fleet-default outbound proxy. Off by default; restart-required. */
      outboundProxy: OutboundProxyFileSchema.optional(),
    })
    .optional(),
  /** PostgreSQL backend; absent → local SQLite. Restart-required. */
  database: DatabaseConfigSchema.optional(),
  /** S3 artifact storage; absent → local filesystem. Restart-required. */
  artifacts: ArtifactsConfigSchema.optional(),
  security: z
    .object({
      authMode: z.enum(["required", "disabled"]).optional(),
      /** MFA enforcement policy. Runtime-editable knob, like authMode. */
      mfaPolicy: z.enum(["optional", "required_privileged", "required_all"]).optional(),
      /** Self-service registration. `closed` is the hard default;
       * `open` lets any visitor create a local `member`. Runtime-editable. */
      registrationMode: z.enum(["closed", "open"]).optional(),
      secretKey: SecretRefSchema.optional(),
      webhookSecret: SecretRefSchema.optional(),
      metricsToken: SecretRefSchema.optional(),
      // No `credentialProviders` here: credentials are resolved by the worker,
      // just-in-time before the declaring stage. Declare providers in
      // `flowwright.worker.yaml` instead.
    })
    .optional(),
  operational: OperationalConfigSchema.optional(),
  /** Fleet-aware scheduling. `specializedLabels`/`specializedCapabilities`
   * mark scarce resources whose workers are preserved for work that needs them;
   * `poolQuotas` caps concurrent runs requiring a given label. Re-applied on reload. */
  scheduling: z
    .object({
      specializedLabels: z.array(z.string().min(1)).optional(),
      specializedCapabilities: z.array(z.string().min(1)).optional(),
      poolQuotas: z.record(z.string().min(1), z.number().int().positive()).optional(),
    })
    .optional(),
  resources: z
    .object({
      /** When true, projects/users present in the DB but absent from the file are deleted. */
      prune: z.boolean().optional(),
      projects: z.array(ProjectSpecSchema).optional(),
      users: z.array(UserSpecSchema).optional(),
      /** Server-owned worker identities. */
      workers: z.array(WorkerIdentitySpecSchema).optional(),
    })
    .optional(),
  /** User notifications. Restart-required. */
  notifications: z
    .object({
      /** Email channel. SMTP only in v1; the password is a secret
       * indirection, never a literal. */
      email: z
        .object({
          enabled: z.boolean().default(false),
          transport: z.literal("smtp").default("smtp"),
          host: z.string().min(1),
          port: z.number().int().positive().default(587),
          tls: z.enum(["starttls", "tls", "none"]).default("starttls"),
          username: z.string().optional(),
          password: SecretRefSchema.optional(),
          from: z.string().min(1),
          replyTo: z.string().optional(),
          externalBaseUrl: z.string().url(),
          timeoutMs: z.number().int().positive().default(15_000),
          maxAttempts: z.number().int().positive().default(8),
          /** Hourly send caps (mandatory security mail bypasses). */
          rateLimits: z
            .object({
              perUserPerHour: z.number().int().positive().default(50),
              perWorkspacePerHour: z.number().int().positive().default(500),
              perInstancePerHour: z.number().int().positive().default(2000),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
  // Strict at the root so a consumer calling the schema directly still gets the
  // top-level case; nesting is covered by `droppedKeys` in the parse helpers.
}).strict();
export type ServerConfigFile = z.infer<typeof ServerConfigFileSchema>;
export type EmailChannelConfig = NonNullable<NonNullable<ServerConfigFile["notifications"]>["email"]>;

export const WorkerConfigFileSchema = z.object({
  /** PostgreSQL backend; must match the server's. Absent → SQLite at the
   * shared data dir. Restart-required. */
  database: DatabaseConfigSchema.optional(),
  /** S3 artifact storage; must match the server's. Restart-required. */
  artifacts: ArtifactsConfigSchema.optional(),
  concurrency: z.number().int().nonnegative().optional(),
  labels: z.array(z.string()).optional(),
  /** Extra capabilities advertised beyond auto-detected platform/arch. */
  capabilities: z.array(z.string()).optional(),
  logLevel: LogLevelSchema.optional(),
  policyFile: z.string().optional(),
  /** Inline policy as an opaque object (validated against the policy schema by the worker). */
  policy: z.record(z.string(), z.unknown()).optional(),
  /** External credential providers the worker resolves at run time. */
  credentialProviders: CredentialProvidersSchema.optional(),
  /** Outbound proxy override. `inherit` (default) uses the fleet
   * default; `disabled` forces direct; `custom` uses this worker's own proxy.
   * A `custom` mode requires `url`; its `password` is a {@link SecretRef}. */
  network: z
    .object({
      outboundProxy: z
        .object({
          mode: z.enum(["inherit", "disabled", "custom"]).optional(),
          url: z.string().optional(),
          username: z.string().optional(),
          password: SecretRefSchema.optional(),
          noProxy: z.array(z.string()).optional(),
        })
        .superRefine((v, ctx) => {
          refineProxyFields(v, ctx);
          if (v.mode === "custom" && (v.url === undefined || v.url === ""))
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["url"], message: "custom proxy mode requires a url" });
          if (v.mode !== "custom" && (v.url !== undefined || v.username !== undefined || v.password !== undefined || v.noProxy !== undefined))
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mode"], message: "url/username/password/noProxy require mode: custom" });
        })
        .optional(),
    })
    .optional(),
  /** Container execution via Docker. `mode`: `auto` (default) uses Docker for
   * container stages when a daemon is reachable and falls back to the host
   * otherwise; `disabled` never uses Docker; `required` fails startup if no
   * daemon. When enabled the worker advertises the `docker` capability so
   * container plans route to it. `user` (`uid:gid` or `root`) controls container
   * ownership of workspace writes; `pull` is the image pull policy; `registries`
   * are logged into an isolated config before runs (passwords are {@link SecretRef}). */
  docker: z
    .object({
      mode: z.enum(["auto", "disabled", "required"]).optional(),
      user: z.string().optional(),
      pull: z.enum(["missing", "always", "never"]).optional(),
      cpus: z.string().optional(),
      memory: z.string().optional(),
      network: z.string().optional(),
      /** Target a remote daemon: `host` sets `DOCKER_HOST`, `context` sets
       * `docker --context`. Either puts the worker in remote mode — the run
       * workspace is shipped into a named volume via `docker cp`. */
      host: z.string().optional(),
      context: z.string().optional(),
      registries: z
        .array(z.object({ registry: z.string().min(1), username: z.string().min(1), password: SecretRefSchema }))
        .optional(),
    })
    .optional(),
  /** Container execution via Kubernetes: each container stage runs as a Pod.
   * Opt-in (the block must be present or `FW_KUBERNETES` set). `mode`: `auto`
   * (default) uses the cluster when it's reachable; `required` fails startup
   * otherwise. When enabled the worker advertises the `kubernetes` capability.
   * Docker takes precedence: with Docker enabled this block is ignored
   * (`required` is then a startup error). `kubeconfig`/`inCluster`/`context`
   * select the cluster; `workspace` picks the per-run storage strategy (`pvc`
   * default, `emptyDir` for clusters without usable persistent storage);
   * `workspaceSize` sizes the PVC (default 10Gi); `storageClass` provisions it
   * RWX; `imagePullSecrets` name existing pull secrets in the namespace;
   * `resources` are default requests/limits for stage containers. */
  kubernetes: z
    .object({
      mode: z.enum(["auto", "disabled", "required"]).optional(),
      kubeconfig: z.string().optional(),
      inCluster: z.boolean().optional(),
      context: z.string().optional(),
      namespace: z.string().optional(),
      serviceAccount: z.string().optional(),
      workspace: z.enum(["pvc", "emptyDir"]).optional(),
      workspaceSize: z.string().optional(),
      storageClass: z.string().optional(),
      imagePullSecrets: z.array(z.string()).optional(),
      resources: z
        .object({
          cpuRequest: z.string().optional(),
          cpuLimit: z.string().optional(),
          memoryRequest: z.string().optional(),
          memoryLimit: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  /** Server-owned worker identity: the enrollment name the server knows
   * this worker by, plus its token via `{ fromEnv }` / `{ fromFile }` — never a
   * literal. Presenting it earns the identity's server-assigned trusted labels. */
  identity: z
    .object({ name: z.string().min(1, "identity name is required"), token: SecretRefSchema })
    .optional(),
  /** Control-plane base URL the worker calls to mint provider checkout tokens
   * (the App key stays on the server); authoritative over `FW_SERVER_URL`. Without
   * it (or a worker identity) provider-triggered runs clone the branch tip tokenless. */
  server: z.object({ url: z.string().url() }).optional(),
}).strict();
export type WorkerConfigFile = z.infer<typeof WorkerConfigFileSchema>;

/** Error string with dotted field paths, mirroring `parse*Request`. Reports up to
 *  five issues: an operator fixing a config wants every typo at once, but a
 *  forty-line error line helps nobody. Stays one line — it is written to stderr at
 *  boot and returned as an error body from `POST /api/admin/reload`. */
function zodConfigError(error: z.ZodError): string {
  if (error.issues.length === 0) return "invalid config";
  return error.issues
    .slice(0, 5)
    .map((i) => {
      const path = i.path.map(String).join(".");
      return path === "" ? i.message : `${path}: ${i.message}`;
    })
    .join("; ");
}

/**
 * The worker's policy rules. Mirrors `Policy` in `@flowwright/core` — kept here
 * because api-contract is the IO-free schema layer and core must stay free of
 * zod. A policy is a security control: a misspelled rule that parsed and then
 * enforced nothing would be worse than no policy at all, so unknown keys are
 * rejected like everywhere else in this file.
 */
export const PolicySchema = z
  .object({
    requireStages: z.array(z.string()).optional(),
    forbidStages: z.array(z.string()).optional(),
    forbidCommands: z.array(z.string()).optional(),
    forbidShell: z.boolean().optional(),
    allowedContainers: z.array(z.string()).optional(),
    requireDigestPinnedImages: z.boolean().optional(),
    allowedLabels: z.array(z.string()).optional(),
    allowedCapabilities: z.array(z.string()).optional(),
    requireLabels: z.array(z.string()).optional(),
    requireDockerForContainers: z.boolean().optional(),
    productionLabels: z.array(z.string()).optional(),
    productionBranches: z.array(z.string()).optional(),
    productionTags: z.array(z.string()).optional(),
  })
  .strict();
export type PolicyFile = z.infer<typeof PolicySchema>;

/** Validate a policy from an inline config block or a `policyFile`. */
export function parsePolicy(raw: unknown): Result<PolicyFile> {
  return parseConfigFile(PolicySchema, raw, "policy must be a mapping");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Keys present in the source document that the schema discarded — the typo
 * detector. Zod strips unknown keys silently, so a misspelled `secuirty:` or
 * `retention.maxAgeDay` would boot clean and do nothing. Diffing input against
 * output catches them at every depth, without marking twenty-odd sub-schemas
 * strict and without the next one added quietly opting out.
 *
 * One-directional (raw → parsed), so keys the schema *adds* — defaults like
 * `notifications.email.port` — are invisible to it, and `z.record` fields
 * (`scheduling.poolQuotas`) appear on both sides and are never flagged.
 */
function droppedKeys(raw: unknown, parsed: unknown, path: string[] = [], out: string[] = []): string[] {
  if (Array.isArray(raw) && Array.isArray(parsed)) {
    for (let i = 0; i < raw.length; i++) droppedKeys(raw[i], parsed[i], [...path, String(i)], out);
  } else if (isPlainObject(raw) && isPlainObject(parsed)) {
    for (const key of Object.keys(raw)) {
      if (!(key in parsed)) out.push([...path, key].join("."));
      else droppedKeys(raw[key], parsed[key], [...path, key], out);
    }
  }
  return out;
}

function parseConfigFile<T>(schema: z.ZodType<T>, raw: unknown, notMapping = "config file must be a mapping"): Result<T> {
  if (typeof raw !== "object" || raw === null) return fail(notMapping);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return fail(zodConfigError(parsed.error));
  const unknown = droppedKeys(raw, parsed.data);
  if (unknown.length > 0) return fail(`unknown config key(s): ${unknown.join(", ")}`);
  return ok(parsed.data);
}

export function parseServerConfigFile(raw: unknown): Result<ServerConfigFile> {
  return parseConfigFile(ServerConfigFileSchema, raw);
}

export function parseWorkerConfigFile(raw: unknown): Result<WorkerConfigFile> {
  return parseConfigFile(WorkerConfigFileSchema, raw);
}

/** Normalize a file's `operational` section into the `PATCH /api/config` request
 * shape (coercing the friendly `rateLimit: off` to `null`) so the loader can feed
 * it through the same `applyOperationalConfig` path the controller uses. */
export function operationalToUpdateConfig(op: OperationalConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (op.logLevel !== undefined) out.logLevel = op.logLevel;
  if (op.concurrency !== undefined) out.concurrency = op.concurrency;
  if (op.rateLimit !== undefined) out.rateLimit = op.rateLimit === "off" ? null : op.rateLimit;
  if (op.retention !== undefined) out.retention = op.retention;
  if (op.ui !== undefined) out.ui = op.ui;
  return out;
}
