/**
 * Request bodies that cross the trust boundary, plus pure parsers that validate
 * untrusted input into a typed value or an {@link ApiError}. The server calls
 * these instead of hand-checking `typeof` in route handlers; a future Fastify
 * schema or a worker could reuse them unchanged.
 *
 * These validate *shape*, not domain semantics — e.g. a `schedule` must be a
 * string here, but whether the cron expression is well-formed stays a server
 * concern (it owns the cron evaluator).
 */
import { z } from "zod";
import { UiLocaleSchema } from "./locales.js";
import { fail, ok, type Result } from "./errors.js";
import { normalizeNoProxy, parseProxyUrl } from "./outbound-proxy-validate.js";

const OPTIONAL_STRING_FIELDS = ["branch", "file", "setup", "schedule"] as const;

export const CreateProjectRequestSchema = z.object({
  name: z.string().refine((v) => v.trim() !== "", "name is required"),
  repo: z.string().refine((v) => v.trim() !== "", "repo is required"),
  /** Owning workspace. Omitted = the Default workspace. */
  workspaceId: z.string().optional(),
  branch: z.string().optional(),
  file: z.string().optional(),
  setup: z.string().optional(),
  schedule: z.string().optional(),
  // Run routing nested under `worker` (matches config-as-code). Used for both
  // create and update. `requiredLabels`, `requiredCapabilities`,
  // `preferredLabels` (soft affinity).
  worker: z
    .object({
      requiredLabels: z.array(z.string().min(1)).optional(),
      requiredCapabilities: z.array(z.string().min(1)).optional(),
      preferredLabels: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  // Scheduling: default run priority (higher claims first) and the cap on
  // simultaneously-running runs (null/omitted = unlimited).
  priority: z.number().int().optional(),
  maxConcurrency: z.number().int().positive().nullable().optional(),
});

export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

/** Workspace-qualified project writes take ownership exclusively from the URL. */
export const WorkspaceProjectRequestSchema = CreateProjectRequestSchema.omit({ workspaceId: true }).strict();
export type WorkspaceProjectRequest = z.infer<typeof WorkspaceProjectRequestSchema>;

export function parseCreateProjectRequest(body: unknown): Result<CreateProjectRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = CreateProjectRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

export function parseWorkspaceProjectRequest(body: unknown): Result<WorkspaceProjectRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = WorkspaceProjectRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// A conservative safe subset of git ref names: word chars, dot, slash, dash; no leading
// dash (git-arg-injection guard), no `..`, no whitespace/control chars, bounded length.
const GIT_REF = /^(?!-)(?!.*\.\.)[\w./-]{1,255}$/;
export const RunTriggerRequestSchema = z.object({
  branch: z.string().trim().refine((v) => v === "" || GIT_REF.test(v), "invalid branch name").optional(),
});
export type RunTriggerRequest = z.infer<typeof RunTriggerRequestSchema>;

/** Parse the optional `{ branch }` body of a manual project-run trigger. A missing/empty body
 * or blank branch is valid (server falls back to the project/repo default). */
export function parseRunTriggerRequest(body: unknown): Result<RunTriggerRequest> {
  if (body === undefined || body === null || body === "") return ok({});
  if (typeof body !== "object") return fail("body must be a JSON object");
  const parsed = RunTriggerRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  const branch = parsed.data.branch?.trim();
  return branch ? ok({ branch }) : ok({});
}

// --- Workspaces ---

const WORKSPACE_SLUG = /^[a-z0-9][a-z0-9-]*$/;
const WORKSPACE_ROLES = ["workspace_admin", "workspace_member", "workspace_viewer"] as const;

export const CreateWorkspaceRequestSchema = z.object({
  slug: z.string().regex(WORKSPACE_SLUG, "slug must be lowercase alphanumeric/hyphen"),
  name: z.string().refine((v) => v.trim() !== "", "name is required"),
});
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;

export function parseCreateWorkspaceRequest(body: unknown): Result<CreateWorkspaceRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = CreateWorkspaceRequestSchema.safeParse(body);
  return parsed.success ? ok(parsed.data) : fail(zodRequestError(parsed.error));
}

export const UpdateWorkspaceRequestSchema = z.object({
  name: z.string().refine((v) => v.trim() !== "", "name is required").optional(),
  archived: z.boolean().optional(),
  /** Cap on simultaneously-running runs; null clears it (unlimited). */
  maxConcurrency: z.number().int().positive().nullable().optional(),
  /** Retention window in days; null clears it (inherit instance default). */
  retentionDays: z.number().int().positive().nullable().optional(),
  /** Allowed worker-label ceiling; null/[] clears it (unrestricted). */
  allowedLabels: z.array(z.string().min(1)).nullable().optional(),
  /** Artifact storage quota in bytes; null clears it (unlimited). */
  artifactQuotaBytes: z.number().int().positive().nullable().optional(),
});
export type UpdateWorkspaceRequest = z.infer<typeof UpdateWorkspaceRequestSchema>;

export function parseUpdateWorkspaceRequest(body: unknown): Result<UpdateWorkspaceRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = UpdateWorkspaceRequestSchema.safeParse(body);
  return parsed.success ? ok(parsed.data) : fail(zodRequestError(parsed.error));
}

export const WorkspaceMemberRequestSchema = z.object({
  userId: z.string().min(1, "userId is required"),
  role: z.enum(WORKSPACE_ROLES),
});
export type WorkspaceMemberRequest = z.infer<typeof WorkspaceMemberRequestSchema>;

export function parseWorkspaceMemberRequest(body: unknown): Result<WorkspaceMemberRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = WorkspaceMemberRequestSchema.safeParse(body);
  return parsed.success ? ok(parsed.data) : fail(zodRequestError(parsed.error));
}

/** Body for changing an existing member's role (the userId is in the route). */
export const SetWorkspaceMemberRoleRequestSchema = z.object({ role: z.enum(WORKSPACE_ROLES) });
export type SetWorkspaceMemberRoleRequest = z.infer<typeof SetWorkspaceMemberRoleRequestSchema>;

export function parseSetWorkspaceMemberRoleRequest(body: unknown): Result<SetWorkspaceMemberRoleRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = SetWorkspaceMemberRoleRequestSchema.safeParse(body);
  return parsed.success ? ok(parsed.data) : fail(zodRequestError(parsed.error));
}

/** Plan-upload body for `POST /api/runs`. The plan itself is validated against
 * the IR contract by `@flowwright/core` (`validateExecutionPlan`); here we only
 * assert the envelope carries a `plan` object. */
export const RunUploadRequestSchema = z.object({
  plan: z.custom<unknown>((v) => typeof v === "object" && v !== null, "plan is required"),
});

export type RunUploadRequest = z.infer<typeof RunUploadRequestSchema>;

export function parseRunUploadRequest(body: unknown): Result<RunUploadRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = RunUploadRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

/** A credential name as referenced from a pipeline's `credentials: [...]`. */
const CREDENTIAL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const CredentialScopeSchema = z.union([
  z.object({ kind: z.literal("instance") }),
  z.object({ kind: z.literal("workspace"), workspaceId: z.string().refine((v) => v.trim() !== "", "workspaceId is required") }),
  z.object({ kind: z.literal("project"), projectId: z.string().refine((v) => v.trim() !== "", "projectId is required") }),
]);

const nonEmpty = (label: string) => z.string().refine((v) => v !== "", `${label} is required`);
const credentialNameField = z.string().regex(CREDENTIAL_NAME, "name must start alphanumeric and contain only letters, digits, . _ -");

const credentialType = z.enum(["secretText", "secretFile", "usernamePassword", "sshPrivateKey"]);
const workerLabels = z.array(z.string().min(1)).optional();

// A value-bearing credential  stored in the built-in encrypted store: the
// value shape depends on `type`. `allowedWorkerLabels` restricts use.
const BuiltinCredentialSchema = z.discriminatedUnion("type", [
  z.object({ name: credentialNameField, type: z.literal("secretText"), scope: CredentialScopeSchema, value: nonEmpty("value"), allowedWorkerLabels: workerLabels }),
  z.object({ name: credentialNameField, type: z.literal("secretFile"), scope: CredentialScopeSchema, value: nonEmpty("value"), allowedWorkerLabels: workerLabels }),
  z.object({ name: credentialNameField, type: z.literal("usernamePassword"), scope: CredentialScopeSchema, username: nonEmpty("username"), password: nonEmpty("password"), allowedWorkerLabels: workerLabels }),
  z.object({ name: credentialNameField, type: z.literal("sshPrivateKey"), scope: CredentialScopeSchema, privateKey: nonEmpty("privateKey"), passphrase: z.string().optional(), allowedWorkerLabels: workerLabels }),
]);

// A provider-backed credential: nothing is stored in FlowWright — the
// value lives in an external system referenced by `providerRef`.
const ProviderBackedCredentialSchema = z.object({
  name: credentialNameField,
  type: credentialType,
  scope: CredentialScopeSchema,
  provider: z.enum(["env", "file", "vault"]),
  providerRef: nonEmpty("providerRef"),
  allowedWorkerLabels: workerLabels,
  // Strict: this arm is tried first, so without it a body carrying both
  // `provider` and `value` matched here and the secret was stripped in silence.
}).strict();

export const CreateCredentialRequestSchema = z.union([ProviderBackedCredentialSchema, BuiltinCredentialSchema]);

export type CreateCredentialRequest = z.infer<typeof CreateCredentialRequestSchema>;
/** The value-bearing (built-in store) create form, used where a plaintext is serialized. */
export type CreateBuiltinCredentialRequest = z.infer<typeof BuiltinCredentialSchema>;

export function parseCreateCredentialRequest(body: unknown): Result<CreateCredentialRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  // Default a missing `type` to secretText (compatibility). The union tries
  // the provider-backed form first (needs `provider`), then the value-bearing form.
  const withType = "type" in body ? body : { ...body, type: "secretText" };
  const parsed = CreateCredentialRequestSchema.safeParse(withType);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Rotate a credential's value: the new value in the same typed shape as
// create, without name/scope. The service rejects a type that differs from the
// stored credential.
export const RotateCredentialRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("secretText"), value: nonEmpty("value") }),
  z.object({ type: z.literal("secretFile"), value: nonEmpty("value") }),
  z.object({ type: z.literal("usernamePassword"), username: nonEmpty("username"), password: nonEmpty("password") }),
  z.object({ type: z.literal("sshPrivateKey"), privateKey: nonEmpty("privateKey"), passphrase: z.string().optional() }),
]);

export type RotateCredentialRequest = z.infer<typeof RotateCredentialRequestSchema>;

export function parseRotateCredentialRequest(body: unknown): Result<RotateCredentialRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const withType = "type" in body ? body : { ...body, type: "secretText" };
  const parsed = RotateCredentialRequestSchema.safeParse(withType);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Restrict a credential to worker labels. Empty array / omitted = unrestricted.
export const CredentialWorkerLabelsRequestSchema = z.object({
  allowedWorkerLabels: z.array(z.string().min(1)).nullable().optional(),
});

export type CredentialWorkerLabelsRequest = z.infer<typeof CredentialWorkerLabelsRequestSchema>;

export function parseCredentialWorkerLabelsRequest(body: unknown): Result<CredentialWorkerLabelsRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = CredentialWorkerLabelsRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Outbound proxy admin update. `password` is write-only; omit to keep
// the stored value, or set `clearPassword: true` to remove it (mutually
// exclusive). `username`+`password` are both-or-neither (Basic auth). The
// normalized `url`/`noProxy` come back canonicalized so the service stores one form.
export const UpdateOutboundProxyConfigSchema = z.object({
  enabled: z.boolean().optional(),
  url: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  clearPassword: z.boolean().optional(),
  noProxy: z.array(z.string()).optional(),
});

export interface UpdateOutboundProxyConfig {
  enabled?: boolean;
  url?: string;
  username?: string | null;
  password?: string;
  clearPassword?: boolean;
  noProxy?: string[];
}

export function parseUpdateOutboundProxyConfigRequest(body: unknown): Result<UpdateOutboundProxyConfig> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = UpdateOutboundProxyConfigSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  const v = parsed.data;
  if (v.password !== undefined && v.clearPassword === true)
    return fail("supply either password or clearPassword, not both");
  const out: UpdateOutboundProxyConfig = {};
  if (v.enabled !== undefined) out.enabled = v.enabled;
  if (v.url !== undefined) {
    const u = parseProxyUrl(v.url);
    if (!u.ok) return u;
    out.url = u.value.url;
  }
  // Empty username string clears it; otherwise pass through.
  if (v.username !== undefined) out.username = v.username === "" ? null : v.username;
  if (v.password !== undefined) out.password = v.password;
  if (v.clearPassword !== undefined) out.clearPassword = v.clearPassword;
  if (v.noProxy !== undefined) {
    const n = normalizeNoProxy(v.noProxy);
    if (!n.ok) return n;
    out.noProxy = n.value;
  }
  return ok(out);
}

// Admin-managed fleet-default SMTP (email delivery) config. `password`/`clearPassword`
// are mutually exclusive. All fields optional so a PUT patches the stored row;
// coherence (an enabled config needs host/from/externalBaseUrl, username⇔password)
// is a service concern.
export const UpdateSmtpConfigSchema = z.object({
  enabled: z.boolean().optional(),
  host: z.string().optional(),
  port: z.number().int().positive().optional(),
  tls: z.enum(["starttls", "tls", "none"]).optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  clearPassword: z.boolean().optional(),
  from: z.string().optional(),
  replyTo: z.string().optional(),
  externalBaseUrl: z.string().url().optional(),
  timeoutMs: z.number().int().positive().optional(),
  maxAttempts: z.number().int().positive().optional(),
  rateLimits: z
    .object({
      perUserPerHour: z.number().int().positive(),
      perWorkspacePerHour: z.number().int().positive(),
      perInstancePerHour: z.number().int().positive(),
    })
    .optional(),
});

export interface UpdateSmtpConfig {
  enabled?: boolean;
  host?: string;
  port?: number;
  tls?: "starttls" | "tls" | "none";
  username?: string | null;
  password?: string;
  clearPassword?: boolean;
  from?: string | null;
  replyTo?: string | null;
  externalBaseUrl?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  rateLimits?: { perUserPerHour: number; perWorkspacePerHour: number; perInstancePerHour: number };
}

export function parseUpdateSmtpConfigRequest(body: unknown): Result<UpdateSmtpConfig> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = UpdateSmtpConfigSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  const v = parsed.data;
  if (v.password !== undefined && v.clearPassword === true)
    return fail("supply either password or clearPassword, not both");
  const out: UpdateSmtpConfig = {};
  if (v.enabled !== undefined) out.enabled = v.enabled;
  if (v.host !== undefined) out.host = v.host.trim();
  if (v.port !== undefined) out.port = v.port;
  if (v.tls !== undefined) out.tls = v.tls;
  // Empty username string clears it; otherwise pass through.
  if (v.username !== undefined) out.username = v.username === "" ? null : v.username;
  if (v.password !== undefined) out.password = v.password;
  if (v.clearPassword !== undefined) out.clearPassword = v.clearPassword;
  if (v.from !== undefined) out.from = v.from.trim() === "" ? null : v.from.trim();
  if (v.replyTo !== undefined) out.replyTo = v.replyTo.trim() === "" ? null : v.replyTo.trim();
  if (v.externalBaseUrl !== undefined) out.externalBaseUrl = v.externalBaseUrl;
  if (v.timeoutMs !== undefined) out.timeoutMs = v.timeoutMs;
  if (v.maxAttempts !== undefined) out.maxAttempts = v.maxAttempts;
  if (v.rateLimits !== undefined) out.rateLimits = v.rateLimits;
  return ok(out);
}

// Admin-managed source-control provider *app* config (multiple app configurations: many
// apps per provider). Create is a POST with `provider` in the body (server mints the
// id); update is a PATCH keyed by the config id, with `provider` merged from the
// stored row (immutable). Secrets are plaintext here (HTTPS, encrypted server-side)
// and OPTIONAL — omitted on update keeps the stored blob. Provider-specific required
// non-secret fields are enforced by the discriminated union; whether enough secret
// material exists to *enable* the adapter is a service concern.
export const PutSourceControlProviderRequestSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("github"),
    label: z.string().max(80).optional(),
    appId: z.string().min(1, "appId is required"),
    appSlug: z.string().min(1, "appSlug is required"),
    clientId: z.string().optional(),
    baseUrl: z.string().url().optional(),
    enabled: z.boolean().optional(),
    privateKey: z.string().min(1).optional(),
    webhookSecret: z.string().min(1).optional(),
    clientSecret: z.string().min(1).optional(),
  }),
  z.object({
    provider: z.literal("gitlab"),
    label: z.string().max(80).optional(),
    clientId: z.string().min(1, "clientId is required"),
    baseUrl: z.string().url().optional(),
    enabled: z.boolean().optional(),
    clientSecret: z.string().min(1).optional(),
  }),
]);
export type PutSourceControlProviderRequest = z.infer<typeof PutSourceControlProviderRequestSchema>;
/** Parse a create (POST) request — `provider` comes from the body. */
export function parseCreateSourceControlProviderRequest(body: unknown): Result<PutSourceControlProviderRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = PutSourceControlProviderRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}
/** Parse an update (PATCH) request — `provider` is fixed by the stored row and merged in. */
export function parsePutSourceControlProviderRequest(body: unknown, provider: string): Result<PutSourceControlProviderRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = PutSourceControlProviderRequestSchema.safeParse({ ...body, provider });
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

const USER_NAME = /^[\w][\w .-]{0,63}$/;
const RoleSchema = z.enum(["admin", "member", "viewer"]);

export const CreateUserRequestSchema = z.object({
  name: z.string().regex(USER_NAME, "name must be 1–64 chars: letters, digits, space, . _ -"),
  role: RoleSchema.optional(),
});
export type CreateUserRequest = z.infer<typeof CreateUserRequestSchema>;
export function parseCreateUserRequest(body: unknown): Result<CreateUserRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = CreateUserRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

/** Create a service account. When `workspaceScope` is set the account is confined
 * to that one workspace with `workspaceRole` (defaults to `workspace_member`);
 * otherwise it is a global account with the coarse `role`. */
export const CreateServiceAccountRequestSchema = z.object({
  name: z.string().regex(USER_NAME, "name must be 1–64 chars: letters, digits, space, . _ -"),
  role: RoleSchema.optional(),
  workspaceScope: z.string().min(1).optional(),
  workspaceRole: z.enum(WORKSPACE_ROLES).optional(),
});
export type CreateServiceAccountRequest = z.infer<typeof CreateServiceAccountRequestSchema>;
export function parseCreateServiceAccountRequest(body: unknown): Result<CreateServiceAccountRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = CreateServiceAccountRequestSchema.safeParse(body);
  return parsed.success ? ok(parsed.data) : fail(zodRequestError(parsed.error));
}

export const UpdateUserRequestSchema = z.object({ role: RoleSchema });
export type UpdateUserRequest = z.infer<typeof UpdateUserRequestSchema>;
export function parseUpdateUserRequest(body: unknown): Result<UpdateUserRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = UpdateUserRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Worker identity. Name is the stable enrollment key; trustedLabels are the
// server-granted privileged labels. The token is generated server-side, never supplied.
const WORKER_IDENTITY_NAME = /^[\w][\w.-]{0,63}$/;
export const CreateWorkerIdentityRequestSchema = z.object({
  name: z.string().regex(WORKER_IDENTITY_NAME, "name must be 1–64 chars: letters, digits, . _ -"),
  trustedLabels: z.array(z.string().min(1)).optional(),
});
export type CreateWorkerIdentityRequest = z.infer<typeof CreateWorkerIdentityRequestSchema>;
export function parseCreateWorkerIdentityRequest(body: unknown): Result<CreateWorkerIdentityRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = CreateWorkerIdentityRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Update an identity's trusted labels and/or revocation state (both optional).
export const UpdateWorkerIdentityRequestSchema = z
  .object({
    trustedLabels: z.array(z.string().min(1)).optional(),
    revoked: z.boolean().optional(),
  })
  .refine((v) => v.trustedLabels !== undefined || v.revoked !== undefined, "provide trustedLabels and/or revoked");
export type UpdateWorkerIdentityRequest = z.infer<typeof UpdateWorkerIdentityRequestSchema>;
export function parseUpdateWorkerIdentityRequest(body: unknown): Result<UpdateWorkerIdentityRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = UpdateWorkerIdentityRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Self-service profile update. Name follows the same rules as user creation; email
// is optional and may be cleared with null or an empty string.
export const UpdateProfileRequestSchema = z
  .object({
    name: z.string().regex(USER_NAME, "name must be 1–64 chars: letters, digits, space, . _ -").optional(),
    email: z.union([z.string().email("email must be a valid address"), z.literal(""), z.null()]).optional(),
    locale: UiLocaleSchema.nullable().optional(),
    // IANA display timezone (e.g. "America/New_York"); null clears it back to
    // browser-auto. Deep validity is checked server-side via Intl.
    timezone: z.union([z.string().min(1), z.null()]).optional(),
  })
  .refine(
    (v) => v.name !== undefined || v.email !== undefined || v.locale !== undefined || v.timezone !== undefined,
    "nothing to update",
  );
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequestSchema>;
export function parseUpdateProfileRequest(body: unknown): Result<UpdateProfileRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = UpdateProfileRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

export const LoginRequestSchema = z.object({
  name: z.string().refine((v) => v.trim() !== "", "name is required"),
  password: z.string().refine((v) => v !== "", "password is required"),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;
export function parseLoginRequest(body: unknown): Result<LoginRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = LoginRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

export const ChangePasswordRequestSchema = z.object({
  currentPassword: z.string().optional(),
  password: z.string().min(12, "password must be at least 12 characters"),
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;
export function parseChangePasswordRequest(body: unknown): Result<ChangePasswordRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = ChangePasswordRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// First-run onboarding: claim the bootstrap admin by proving knowledge of its
// temporary password, then set the real username, optional email, and password.
export const SetupRequestSchema = z.object({
  tempPassword: z.string().refine((v) => v !== "", "the setup password is required"),
  username: z.string().regex(USER_NAME, "name must be 1–64 chars: letters, digits, space, . _ -"),
  email: z.union([z.string().email("email must be a valid address"), z.literal(""), z.null()]).optional(),
  password: z.string().min(12, "password must be at least 12 characters"),
});
export type SetupRequest = z.infer<typeof SetupRequestSchema>;
export function parseSetupRequest(body: unknown): Result<SetupRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = SetupRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Self-service registration. `.strict()` so a submitted role/kind/
// workspaceId/token is rejected rather than silently ignored — the server assigns
// all authority (fixed human `member`). Same name/email/password rules as setup.
export const RegisterRequestSchema = z
  .object({
    username: z.string().regex(USER_NAME, "name must be 1–64 chars: letters, digits, space, . _ -"),
    email: z.union([z.string().email("email must be a valid address"), z.literal(""), z.null()]).optional(),
    password: z.string().min(12, "password must be at least 12 characters"),
  })
  .strict();
export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;
export function parseRegisterRequest(body: unknown): Result<RegisterRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = RegisterRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// ── Multi-factor auth ──

// A TOTP or recovery code submitted at a factor step. Bounded; the service decides
// whether it's a 6-digit TOTP or a recovery code. Never echoed back in errors.
export const MfaCodeRequestSchema = z.object({
  code: z.string().min(1, "a code is required").max(64),
});
export type MfaCodeRequest = z.infer<typeof MfaCodeRequestSchema>;
export function parseMfaCodeRequest(body: unknown): Result<MfaCodeRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = MfaCodeRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Begin enrollment: current password re-auth (required even in-session).
export const MfaEnrollRequestSchema = z.object({
  currentPassword: z.string().min(1, "current password is required"),
});
export type MfaEnrollRequest = z.infer<typeof MfaEnrollRequestSchema>;
export function parseMfaEnrollRequest(body: unknown): Result<MfaEnrollRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = MfaEnrollRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Regenerate recovery codes / disable MFA: current password + a live factor.
export const MfaReauthRequestSchema = z.object({
  currentPassword: z.string().min(1, "current password is required"),
  code: z.string().min(1, "a code is required").max(64),
});
export type MfaReauthRequest = z.infer<typeof MfaReauthRequestSchema>;
export function parseMfaReauthRequest(body: unknown): Result<MfaReauthRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = MfaReauthRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Administrator reset of another user's MFA: a required, audited reason.
export const MfaResetRequestSchema = z.object({
  reason: z.string().min(1, "a reason is required").max(500),
});
export type MfaResetRequest = z.infer<typeof MfaResetRequestSchema>;
export function parseMfaResetRequest(body: unknown): Result<MfaResetRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = MfaResetRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// ── Source-control provider integration ──

/** A bounded glob/pattern token (branch, tag, or ref filter). Length-capped and
 * restricted to a documented character set so patterns can't smuggle regex/shell
 * metacharacters into later evaluation. Supports `*` and `?` wildcards. */
const GlobPatternSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._/*?\-]+$/, "pattern may only contain letters, digits, and . _ / - * ?");

/** A provider-neutral trigger policy. All sections optional; the default (no
 * sections) means no provider-triggered execution. */
export const TriggerPolicyRequestSchema = z
  .object({
    push: z.object({ branches: z.array(GlobPatternSchema).max(50) }).strict().optional(),
    pullRequest: z.object({ actions: z.array(z.enum(["opened", "synchronize", "reopened", "closed"])).max(10) }).strict().optional(),
    tag: z.object({ patterns: z.array(GlobPatternSchema).max(50) }).strict().optional(),
  })
  .strict();
export type TriggerPolicyRequest = z.infer<typeof TriggerPolicyRequestSchema>;
export function parseTriggerPolicyRequest(body: unknown): Result<TriggerPolicyRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = TriggerPolicyRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

/** Link a project to a provider repository discovered through an installation. */
export const RepositoryLinkRequestSchema = z
  .object({
    installationId: z.string().min(1, "installationId is required"),
    providerRepositoryId: z.string().min(1, "providerRepositoryId is required"),
    pipelinePath: z.string().optional(),
    defaultBranch: z.string().optional(),
    triggers: TriggerPolicyRequestSchema.optional(),
  })
  .strict();
export type RepositoryLinkRequest = z.infer<typeof RepositoryLinkRequestSchema>;
export function parseRepositoryLinkRequest(body: unknown): Result<RepositoryLinkRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = RepositoryLinkRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

/** Connect a provider installation to a workspace. Direct connections supply
 * `providerInstallationId`; browser-based providers resolve it through an
 * OAuth/App callback. */
export const ConnectInstallationRequestSchema = z
  .object({
    providerInstallationId: z.string().min(1, "providerInstallationId is required"),
    baseUrl: z.string().url().optional(),
  })
  .strict();
export type ConnectInstallationRequest = z.infer<typeof ConnectInstallationRequestSchema>;
export function parseConnectInstallationRequest(body: unknown): Result<ConnectInstallationRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = ConnectInstallationRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Runtime-editable server config. Only operationally safe knobs are here; auth
// mode and security toggles stay env-only. `artifactQuotaBytes: null` means
// unlimited; a positive number caps artifact storage (GC enforces it).
export const UpdateConfigRequestSchema = z.object({
  // Each retention dimension is independently editable; null/0 unsets it.
  retention: z
    .object({
      artifactQuotaBytes: z.number().int().nonnegative().nullable().optional(),
      keepPerProject: z.number().int().nonnegative().nullable().optional(),
      maxAgeDays: z.number().int().nonnegative().nullable().optional(),
    })
    .optional(),
  // null disables rate limiting; an object sets the per-window limit (live).
  rateLimit: z
    .object({ limit: z.number().int().positive(), windowMs: z.number().int().positive() })
    .nullable()
    .optional(),
  logLevel: z.enum(["debug", "info", "warn", "error"]).optional(),
  // In-process worker pool size; 0 delegates execution to external workers.
  concurrency: z.number().int().nonnegative().optional(),
  // Auth enforcement. `disabled` opens the server to anyone (every caller an
  // implicit admin) — a deliberately destructive, admin-only action.
  authMode: z.enum(["required", "disabled"]).optional(),
  // MFA enforcement policy: optional | required_privileged | required_all.
  mfaPolicy: z.enum(["optional", "required_privileged", "required_all"]).optional(),
  // Self-service registration: `open` lets any visitor create a member.
  registrationMode: z.enum(["closed", "open"]).optional(),
  // Public base URL of this control plane: provider webhook/callback URLs
  // and run links derive from it. Must be an absolute http(s) URL; null clears it.
  externalBaseUrl: z.string().url().refine((v) => /^https?:\/\//i.test(v), "externalBaseUrl must be an http(s) URL").nullable().optional(),
  // Web UI appearance: the server-wide default theme and an optional lock that
  // forces it for every user (hiding the per-user switcher).
  ui: z
    .object({
      defaultTheme: z.enum(["light", "dark", "system"]).optional(),
      enforceTheme: z.boolean().optional(),
      defaultLocale: UiLocaleSchema.optional(),
      defaultTimezone: z.string().nullable().optional(),
    })
    .optional(),
  // Instance-wide one-time flag: the optional first-run "getting started" wizard
  // was completed or dismissed. Only ever set to true (there is no "re-arm").
  onboardingDismissed: z.boolean().optional(),
});
export type UpdateConfigRequest = z.infer<typeof UpdateConfigRequestSchema>;
export function parseUpdateConfigRequest(body: unknown): Result<UpdateConfigRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = UpdateConfigRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

// Instance-wide announcement banners (admin-authored Markdown). `body` is the
// Markdown source; `startsAt`/`endsAt` bound an optional schedule window (epoch ms).
export const AnnouncementCreateRequestSchema = z
  .object({
    title: z.string().nullable().optional(),
    body: z.string().refine((v) => v.trim() !== "", "body is required"),
    level: z.enum(["info", "warning", "critical"]).default("info"),
    enabled: z.boolean().default(true),
    dismissible: z.boolean().default(true),
    priority: z.number().int().default(0),
    targetRoles: z.array(RoleSchema).default([]),
    startsAt: z.number().int().nullable().optional(),
    endsAt: z.number().int().nullable().optional(),
  })
  .refine((v) => v.startsAt == null || v.endsAt == null || v.endsAt >= v.startsAt, {
    message: "endsAt must be at or after startsAt",
    path: ["endsAt"],
  });
export type AnnouncementCreateRequest = z.infer<typeof AnnouncementCreateRequestSchema>;

export const AnnouncementUpdateRequestSchema = z
  .object({
    title: z.string().nullable(),
    body: z.string().refine((v) => v.trim() !== "", "body is required"),
    level: z.enum(["info", "warning", "critical"]),
    enabled: z.boolean(),
    dismissible: z.boolean(),
    priority: z.number().int(),
    targetRoles: z.array(RoleSchema),
    startsAt: z.number().int().nullable(),
    endsAt: z.number().int().nullable(),
  })
  .partial()
  .refine((v) => v.startsAt == null || v.endsAt == null || v.endsAt >= v.startsAt, {
    message: "endsAt must be at or after startsAt",
    path: ["endsAt"],
  });
export type AnnouncementUpdateRequest = z.infer<typeof AnnouncementUpdateRequestSchema>;

export function parseAnnouncementCreateRequest(body: unknown): Result<AnnouncementCreateRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = AnnouncementCreateRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}
export function parseAnnouncementUpdateRequest(body: unknown): Result<AnnouncementUpdateRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = AnnouncementUpdateRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

function zodRequestError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return "invalid request";
  const field = typeof issue.path[0] === "string" ? issue.path[0] : undefined;

  if (field === "name") {
    if (issue.code === "invalid_type" || issue.message === "name is required") return "name is required";
    return issue.message;
  }
  if (field === "repo") {
    if (issue.code === "invalid_type" || issue.message === "repo is required") return "repo is required";
    return issue.message;
  }
  if (field !== undefined && OPTIONAL_STRING_FIELDS.includes(field as (typeof OPTIONAL_STRING_FIELDS)[number])) {
    if (issue.code === "invalid_type") return `${field} must be a string`;
    return issue.message;
  }
  if (field === "plan") return "plan is required";
  if (field === "value") {
    if (issue.code === "invalid_type" || issue.message === "value is required") return "value is required";
    return issue.message;
  }
  return issue.message;
}

// --- notifications ---

export const NotificationPatchRequestSchema = z
  .object({
    read: z.boolean().optional(),
    resolved: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .strict();
export type NotificationPatchRequest = z.infer<typeof NotificationPatchRequestSchema>;

export function parseNotificationPatchRequest(body: unknown): Result<NotificationPatchRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = NotificationPatchRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

export const MarkNotificationsReadRequestSchema = z
  .object({ ids: z.array(z.string()).max(500).optional() })
  .strict();
export type MarkNotificationsReadRequest = z.infer<typeof MarkNotificationsReadRequestSchema>;

export function parseMarkNotificationsReadRequest(body: unknown): Result<MarkNotificationsReadRequest> {
  if (body === undefined || body === null) return ok({});
  if (typeof body !== "object") return fail("body must be a JSON object");
  const parsed = MarkNotificationsReadRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

export const NotificationPreferenceEntrySchema = z
  .object({
    workspaceId: z.string().max(200).default(""),
    category: z.enum(["run", "membership", "operational"]),
    eventType: z.string().max(100).default(""),
    inAppMode: z.enum(["default", "enabled", "disabled"]),
    emailMode: z.enum(["default", "immediate", "digest", "off"]).default("default"),
  })
  .strict();

export const PutNotificationPreferencesRequestSchema = z
  .object({ items: z.array(NotificationPreferenceEntrySchema).max(100) })
  .strict();
export type PutNotificationPreferencesRequest = z.infer<typeof PutNotificationPreferencesRequestSchema>;

export function parsePutNotificationPreferencesRequest(body: unknown): Result<PutNotificationPreferencesRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = PutNotificationPreferencesRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}

export const CreateNotificationSubscriptionRequestSchema = z
  .object({
    resourceType: z.enum(["project", "run"]),
    resourceId: z.string().min(1).max(200),
    eventFilter: z.array(z.string().max(100)).max(20).default([]),
  })
  .strict();
export type CreateNotificationSubscriptionRequest = z.infer<typeof CreateNotificationSubscriptionRequestSchema>;

export function parseCreateNotificationSubscriptionRequest(body: unknown): Result<CreateNotificationSubscriptionRequest> {
  if (typeof body !== "object" || body === null) return fail("body must be a JSON object");
  const parsed = CreateNotificationSubscriptionRequestSchema.safeParse(body);
  if (!parsed.success) return fail(zodRequestError(parsed.error));
  return ok(parsed.data);
}
