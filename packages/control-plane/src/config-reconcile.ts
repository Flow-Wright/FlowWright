/**
 * Declarative resource reconciliation for configuration-as-code: bring the store's
 * projects and users into line with the config file's
 * `resources:` section. Idempotent — applying the same file twice is a no-op — and
 * non-throwing, so a single bad entry (e.g. an unresolvable secret) is logged and
 * skipped rather than aborting a live reload.
 *
 * Identity is by **name** (project ids and user ids are server-generated, so the
 * name is the stable key in the file). Passwords and API tokens are never declared:
 * a newly created user gets one-time credentials, logged once like the bootstrap
 * admin. With `prune: true`, projects/users present in the store but absent from the
 * file are deleted while last-admin protection remains enforced.
 */
import type { EmailChannelConfig, OutboundProxyFileConfig, ServerConfigFile } from "@flowwright/api-contract";
import { normalizeNoProxy } from "@flowwright/api-contract";
import { DEFAULT_WORKSPACE_ID, type OutboundProxyRow, type SmtpConfigRow } from "@flowwright/runtime";
import type { Logger } from "./logger.js";
import { hashToken } from "./auth.js";
import { resolveSecretRef } from "./config-loader.js";
import { decryptSecret, encryptSecret } from "./secrets.js";
import { createProject, deleteProject, setProjectArchived, updateProject, type ServiceContext } from "./services/index.js";
import { createServiceAccount, createUser, deleteUser, setUserRole } from "./users.js";
import { authorizeProjectAction, authorizeWorkspaceAction, systemActor, type ResourceActor } from "./workspace-access.js";

type Resources = NonNullable<ServerConfigFile["resources"]>;
type ProjectSpec = NonNullable<Resources["projects"]>[number];
type WorkerIdentitySpec = NonNullable<Resources["workers"]>[number];

export interface ReconcileReport {
  projectsCreated: number;
  projectsUpdated: number;
  projectsPruned: number;
  usersCreated: number;
  usersUpdated: number;
  usersPruned: number;
  workersCreated: number;
  workersUpdated: number;
  workersPruned: number;
  /** Non-fatal problems (unresolved secrets, conflicts) surfaced for the operator. */
  warnings: string[];
}

const emptyReport = (): ReconcileReport => ({
  projectsCreated: 0,
  projectsUpdated: 0,
  projectsPruned: 0,
  usersCreated: 0,
  usersUpdated: 0,
  usersPruned: 0,
  workersCreated: 0,
  workersUpdated: 0,
  workersPruned: 0,
  warnings: [],
});

/** Order-insensitive set equality for label lists. */
function sameLabels(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((l) => set.has(l));
}

/** Does the stored project differ from what the file declares? */
function projectDrifted(
  current: { repo: string; branch: string | null; file: string; setup: string | null; schedule: string | null; requiredLabels: string[]; requiredCapabilities: string[]; priority: number; maxConcurrency: number | null; preferredLabels: string[] },
  spec: ProjectSpec,
): boolean {
  return (
    current.repo !== spec.repo ||
    current.branch !== (spec.branch ?? null) ||
    current.file !== (spec.file ?? "pipeline.ts") ||
    current.setup !== (spec.setup ?? null) ||
    current.schedule !== (spec.schedule ?? null) ||
    !sameLabels(current.requiredLabels, spec.worker?.labels ?? []) ||
    !sameLabels(current.requiredCapabilities, spec.worker?.capabilities ?? []) ||
    current.priority !== (spec.priority ?? 0) ||
    current.maxConcurrency !== (spec.maxConcurrency ?? null) ||
    !sameLabels(current.preferredLabels, spec.worker?.preferredLabels ?? [])
  );
}

async function reconcileProjects(ctx: ServiceContext, actor: ResourceActor, specs: ProjectSpec[], prune: boolean, report: ReconcileReport): Promise<void> {
  const existing = await ctx.store.listProjects();
  const byName = new Map(existing.map((p) => [p.name, p]));
  const declared = new Set(specs.map((s) => s.name));

  for (const spec of specs) {
    const body = {
      name: spec.name,
      repo: spec.repo,
      ...(spec.branch !== undefined ? { branch: spec.branch } : {}),
      ...(spec.file !== undefined ? { file: spec.file } : {}),
      ...(spec.setup !== undefined ? { setup: spec.setup } : {}),
      ...(spec.schedule !== undefined ? { schedule: spec.schedule } : {}),
      ...(spec.worker?.labels !== undefined || spec.worker?.capabilities !== undefined || spec.worker?.preferredLabels !== undefined
        ? { worker: { ...(spec.worker.labels !== undefined ? { requiredLabels: spec.worker.labels } : {}), ...(spec.worker.capabilities !== undefined ? { requiredCapabilities: spec.worker.capabilities } : {}), ...(spec.worker.preferredLabels !== undefined ? { preferredLabels: spec.worker.preferredLabels } : {}) } }
        : {}),
      ...(spec.priority !== undefined ? { priority: spec.priority } : {}),
      ...(spec.maxConcurrency !== undefined ? { maxConcurrency: spec.maxConcurrency } : {}),
    };
    const current = byName.get(spec.name);
    let projectId: string;
    if (current === undefined) {
      const access = await authorizeWorkspaceAction(ctx, actor, DEFAULT_WORKSPACE_ID, "createProject");
      if (!access.ok) {
        report.warnings.push(`project ${spec.name}: ${access.error.message}`);
        continue;
      }
      const created = await createProject(ctx, body);
      if (!created.ok) {
        report.warnings.push(`project ${spec.name}: ${created.error.message}`);
        continue;
      }
      projectId = created.value.id;
      report.projectsCreated++;
    } else {
      projectId = current.id;
      if (projectDrifted(current, spec)) {
        const access = await authorizeProjectAction(ctx, actor, current.id, "updateProject");
        if (!access.ok) {
          report.warnings.push(`project ${spec.name}: ${access.error.message}`);
          continue;
        }
        const updated = await updateProject(ctx, current.id, body);
        if (!updated.ok) {
          report.warnings.push(`project ${spec.name}: ${updated.error.message}`);
          continue;
        }
        report.projectsUpdated++;
      }
      if (spec.archived !== undefined && current.archived !== spec.archived) {
        const access = await authorizeProjectAction(ctx, actor, current.id, "updateProject");
        if (access.ok) await setProjectArchived(ctx, current.id, spec.archived);
        else report.warnings.push(`project ${spec.name}: ${access.error.message}`);
      }
    }
  }

  if (prune) {
    for (const p of existing) {
      if (declared.has(p.name)) continue;
      const access = await authorizeProjectAction(ctx, actor, p.id, "deleteProject");
      if (!access.ok) {
        report.warnings.push(`prune project ${p.name}: ${access.error.message}`);
        continue;
      }
      const deleted = await deleteProject(ctx, p.id);
      if (deleted.ok && deleted.value.deleted) report.projectsPruned++;
    }
  }
}

async function reconcileUsers(ctx: ServiceContext, specs: NonNullable<Resources["users"]>, prune: boolean, logger: Logger, report: ReconcileReport): Promise<void> {
  const declared = new Set(specs.map((s) => s.name.toLowerCase()));
  for (const spec of specs) {
    const existing = await ctx.store.getUserByName(spec.name);
    if (existing === null) {
      const body = { name: spec.name, ...(spec.role !== undefined ? { role: spec.role } : {}) };
      const created = spec.kind === "service" ? await createServiceAccount(ctx, body) : await createUser(ctx, body);
      if (!created.ok) {
        report.warnings.push(`user ${spec.name}: ${created.error.message}`);
        continue;
      }
      report.usersCreated++;
      // Passwords/tokens can't be declared — surface the one-time credentials once.
      logger.warn("config.user.created", {
        msg: spec.kind === "service"
          ? "config file declared a new service account; use this one-time API token"
          : "config file declared a new user; sign in with this temporary password and change it, or use the one-time API token",
        user: created.value.name,
        role: created.value.role,
        kind: spec.kind ?? "human",
        ...(created.value.temporaryPassword !== undefined ? { temporaryPassword: created.value.temporaryPassword } : {}),
        token: created.value.token,
      });
    } else if (spec.role !== undefined && existing.role !== spec.role) {
      const updated = await setUserRole(ctx, existing.id, { role: spec.role });
      if (updated.ok) report.usersUpdated++;
      else report.warnings.push(`user ${spec.name}: ${updated.error.message}`);
    }
  }

  if (prune) {
    for (const u of await ctx.store.listUsers()) {
      if (declared.has(u.name.toLowerCase())) continue;
      const deleted = await deleteUser(ctx, u.id, undefined);
      if (deleted.ok && deleted.value.deleted) report.usersPruned++;
      else if (!deleted.ok) report.warnings.push(`prune user ${u.name}: ${deleted.error.message}`);
    }
  }
}

/** Order-insensitive label-set drift (mirrors {@link sameLabels}, inverted). */
async function reconcileWorkerIdentities(ctx: ServiceContext, env: NodeJS.ProcessEnv, specs: WorkerIdentitySpec[], prune: boolean, report: ReconcileReport): Promise<void> {
  const declared = new Set(specs.map((s) => s.name));
  for (const spec of specs) {
    const value = resolveSecretRef(spec.token, env);
    if (!value.ok) {
      report.warnings.push(`worker identity ${spec.name}: ${value.error.error}`);
      continue;
    }
    const trustedLabels = spec.trustedLabels ?? [];
    const existing = await ctx.store.getWorkerIdentity(spec.name);
    // The token is re-readable from its ref, so we always (re-)stamp it — idempotent
    // in effect and authoritative (a declared identity is never left revoked). A
    // token shared with another identity violates the unique-token constraint;
    // warn and skip rather than abort the whole reconcile.
    try {
      await ctx.store.upsertWorkerIdentity({ name: spec.name, tokenHash: hashToken(value.value), trustedLabels, createdAt: (ctx.now ?? Date.now)() });
    } catch (err) {
      report.warnings.push(`worker identity ${spec.name}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (existing === null) report.workersCreated++;
    else if (existing.revoked || !sameLabels(existing.trustedLabels, trustedLabels)) report.workersUpdated++;
  }

  if (prune) {
    for (const i of await ctx.store.listWorkerIdentities()) {
      if (declared.has(i.name)) continue;
      if (await ctx.store.deleteWorkerIdentity(i.name)) report.workersPruned++;
    }
  }
}

/**
 * Reconcile the store to the file's `resources:` section. Runs under whatever
 * `ctx.actor` the caller sets (use `config:reconcile`). Returns a report; warnings
 * are non-fatal and meant to be logged by the caller.
 */
export async function reconcileResources(ctx: ServiceContext, resources: Resources | undefined, env: NodeJS.ProcessEnv, logger: Logger): Promise<ReconcileReport> {
  const report = emptyReport();
  if (resources === undefined) return report;
  const systemCtx: ServiceContext = { ...ctx, actor: ctx.actor ?? "config:reconcile" };
  const actor = systemActor(systemCtx.actor ?? "config:reconcile");
  const prune = resources.prune === true;
  if (resources.projects !== undefined) await reconcileProjects(systemCtx, actor, resources.projects, prune, report);
  if (resources.users !== undefined) await reconcileUsers(systemCtx, resources.users, prune, logger, report);
  if (resources.workers !== undefined) await reconcileWorkerIdentities(systemCtx, env, resources.workers, prune, report);
  return report;
}

/**
 * Reconcile the file-declared fleet-default outbound proxy into central
 * state so inheriting workers can use it. The file is authoritative:
 *
 * - Declared → resolve the password `SecretRef`, encrypt it, and store the row as
 *   `source: "file"`. An **enabled** proxy whose password can't be resolved throws
 *   (fail-closed startup — never fall back to a direct connection).
 * - Absent, but the stored row is `source: "file"` → a previously file-managed
 *   declaration was removed: disable it and hand control back to the UI, without
 *   resurrecting any stale URL/password.
 *
 * The revision is bumped only when the effective config actually changes, so a
 * plain restart doesn't churn the revision (which would spuriously flag workers stale).
 */
export async function reconcileOutboundProxy(
  ctx: ServiceContext,
  fileProxy: OutboundProxyFileConfig | undefined,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const current = await ctx.store.getOutboundProxy();

  if (fileProxy === undefined) {
    if (current !== null && current.source === "file") {
      await ctx.store.putOutboundProxy({
        enabled: false,
        url: null,
        username: null,
        passwordEnc: null,
        noProxy: [],
        source: "ui",
        revision: current.revision + 1,
        updatedAt: (ctx.now ?? Date.now)(),
        updatedBy: ctx.actor ?? "config:reconcile",
      });
    }
    return;
  }

  const enabled = fileProxy.enabled ?? false;
  const url = fileProxy.url ?? null;
  const username = fileProxy.username !== undefined && fileProxy.username !== "" ? fileProxy.username : null;
  const noProxyResult = normalizeNoProxy(fileProxy.noProxy ?? []);
  const noProxy = noProxyResult.ok ? noProxyResult.value : [];

  // Resolve the password SecretRef → plaintext. Fail closed for an enabled proxy.
  let plaintext: string | null = null;
  if (fileProxy.password !== undefined) {
    const resolved = resolveSecretRef(fileProxy.password, env);
    if (!resolved.ok) {
      if (enabled) throw new Error(`infra.outboundProxy password could not be resolved: ${resolved.error.error}`);
      plaintext = null;
    } else {
      plaintext = resolved.value;
    }
  }
  if (enabled && username !== null && plaintext === null)
    throw new Error("infra.outboundProxy has a username but no resolvable password");

  // Did the effective config change? Compare safe fields, then the password by
  // decrypting the stored blob (re-encryption produces a fresh IV each boot, so a
  // blob comparison would always look changed).
  const safeSame =
    current !== null &&
    current.enabled === enabled &&
    current.url === url &&
    current.username === username &&
    current.source === "file" &&
    JSON.stringify(current.noProxy) === JSON.stringify(noProxy);
  let passwordSame = false;
  if (safeSame) {
    if (plaintext === null) {
      passwordSame = current!.passwordEnc === null;
    } else if (current!.passwordEnc !== null && ctx.secretKey !== undefined) {
      try {
        passwordSame = decryptSecret(ctx.secretKey, current!.passwordEnc) === plaintext;
      } catch {
        passwordSame = false;
      }
    }
  }
  if (safeSame && passwordSame) return; // unchanged — no revision churn, keep the stored blob

  let passwordEnc: string | null = null;
  if (plaintext !== null) {
    if (ctx.secretKey === undefined) {
      if (enabled) throw new Error("infra.outboundProxy has a password but no secret key is configured");
    } else {
      passwordEnc = encryptSecret(ctx.secretKey, plaintext);
    }
  }

  const next: OutboundProxyRow = {
    enabled,
    url,
    username,
    passwordEnc,
    noProxy,
    source: "file",
    revision: (current?.revision ?? 0) + 1,
    updatedAt: (ctx.now ?? Date.now)(),
    updatedBy: ctx.actor ?? "config:reconcile",
  };
  await ctx.store.putOutboundProxy(next);
}

/**
 * Reconcile the file-declared SMTP config into the single
 * `smtp_config` row. Mirrors {@link reconcileOutboundProxy}: a file declaration
 * owns the row as `source: "file"` (read-only in the UI); removing it hands
 * control back to the UI (`source: "ui"`, disabled). Fail-closed if an enabled
 * config's password SecretRef can't resolve. The revision bumps only on a real
 * change so a plain restart doesn't churn it.
 */
export async function reconcileSmtpConfig(
  ctx: ServiceContext,
  fileEmail: EmailChannelConfig | undefined,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const current = await ctx.store.getSmtpConfig();

  if (fileEmail === undefined) {
    if (current !== null && current.source === "file") {
      await ctx.store.putSmtpConfig({
        enabled: false,
        host: null,
        port: 587,
        tls: "starttls",
        username: null,
        passwordEnc: null,
        fromAddress: null,
        replyTo: null,
        externalBaseUrl: null,
        timeoutMs: 15_000,
        maxAttempts: 8,
        rateLimitsJson: null,
        source: "ui",
        revision: current.revision + 1,
        updatedAt: (ctx.now ?? Date.now)(),
        updatedBy: ctx.actor ?? "config:reconcile",
      });
    }
    return;
  }

  const enabled = fileEmail.enabled ?? false;
  const username = fileEmail.username !== undefined && fileEmail.username !== "" ? fileEmail.username : null;
  const rateLimitsJson = fileEmail.rateLimits !== undefined ? JSON.stringify(fileEmail.rateLimits) : null;

  // Resolve the password SecretRef → plaintext. Fail closed for an enabled channel.
  let plaintext: string | null = null;
  if (fileEmail.password !== undefined) {
    const resolved = resolveSecretRef(fileEmail.password, env);
    if (!resolved.ok) {
      if (enabled) throw new Error(`notifications.email password could not be resolved: ${resolved.error.error}`);
    } else {
      plaintext = resolved.value;
    }
  }
  if (enabled && username !== null && plaintext === null)
    throw new Error("notifications.email has a username but no resolvable password");

  const safeSame =
    current !== null &&
    current.source === "file" &&
    current.enabled === enabled &&
    current.host === fileEmail.host &&
    current.port === fileEmail.port &&
    current.tls === fileEmail.tls &&
    current.username === username &&
    current.fromAddress === fileEmail.from &&
    current.replyTo === (fileEmail.replyTo ?? null) &&
    current.externalBaseUrl === fileEmail.externalBaseUrl &&
    current.timeoutMs === fileEmail.timeoutMs &&
    current.maxAttempts === fileEmail.maxAttempts &&
    current.rateLimitsJson === rateLimitsJson;
  let passwordSame = false;
  if (safeSame) {
    if (plaintext === null) {
      passwordSame = current!.passwordEnc === null;
    } else if (current!.passwordEnc !== null && ctx.secretKey !== undefined) {
      try {
        passwordSame = decryptSecret(ctx.secretKey, current!.passwordEnc) === plaintext;
      } catch {
        passwordSame = false;
      }
    }
  }
  if (safeSame && passwordSame) return; // unchanged — no revision churn

  let passwordEnc: string | null = null;
  if (plaintext !== null) {
    if (ctx.secretKey === undefined) {
      if (enabled) throw new Error("notifications.email has a password but no secret key is configured");
    } else {
      passwordEnc = encryptSecret(ctx.secretKey, plaintext);
    }
  }

  const next: SmtpConfigRow = {
    enabled,
    host: fileEmail.host,
    port: fileEmail.port,
    tls: fileEmail.tls,
    username,
    passwordEnc,
    fromAddress: fileEmail.from,
    replyTo: fileEmail.replyTo ?? null,
    externalBaseUrl: fileEmail.externalBaseUrl,
    timeoutMs: fileEmail.timeoutMs,
    maxAttempts: fileEmail.maxAttempts,
    rateLimitsJson,
    source: "file",
    revision: (current?.revision ?? 0) + 1,
    updatedAt: (ctx.now ?? Date.now)(),
    updatedBy: ctx.actor ?? "config:reconcile",
  };
  await ctx.store.putSmtpConfig(next);
}
