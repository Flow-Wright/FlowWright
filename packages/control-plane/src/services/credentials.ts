// --- credentials -----------------------------------------------------------
import { newId } from "../ids.js";
import type { CredentialRow } from "@flowwright/runtime";
import {
  parseCreateCredentialRequest,
  parseCredentialWorkerLabelsRequest,
  parseRotateCredentialRequest,
  type CreateBuiltinCredentialRequest,
  type CredentialDetailDto,
  type CredentialDto,
  type RotateCredentialRequest,
} from "@flowwright/api-contract";
import { encryptSecret } from "../secrets.js";
import { reencryptAll, type KeyRotationReport } from "../key-rotation.js";
import {
  fail,
  now,
  ok,
  recordAudit,
  type ServiceContext,
  type ServiceResult,
} from "./kernel.js";

function credentialScopeLabel(c: {
  scopeKind: string;
  scopeRef: string | null;
}): string {
  return c.scopeKind === "project" || c.scopeKind === "workspace"
    ? `${c.scopeKind}:${c.scopeRef ?? ""}`
    : c.scopeKind;
}

/** Serialize a typed credential value into the plaintext stored (encrypted). */
function credentialPlaintext(
  req: CreateBuiltinCredentialRequest | RotateCredentialRequest
): string {
  switch (req.type) {
    case "usernamePassword":
      return JSON.stringify({ username: req.username, password: req.password });
    case "sshPrivateKey":
      return JSON.stringify({
        privateKey: req.privateKey,
        ...(req.passphrase !== undefined ? { passphrase: req.passphrase } : {}),
      });
    case "secretText":
    case "secretFile":
      return req.value;
  }
}

function toCredentialDto(c: CredentialRow): CredentialDto {
  return {
    id: c.id,
    name: c.name,
    type: c.type,
    scopeKind: c.scopeKind,
    scopeRef: c.scopeRef,
    provider: c.provider,
    allowedWorkerLabels: c.allowedWorkerLabels,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    lastUsedAt: c.lastUsedAt,
  };
}

async function credentialWorkspaceId(
  ctx: ServiceContext,
  credential: { scopeKind: string; scopeRef: string | null }
): Promise<string | null> {
  if (credential.scopeKind === "workspace") return credential.scopeRef;
  if (credential.scopeKind === "project" && credential.scopeRef !== null)
    return (
      (await ctx.store.getProject(credential.scopeRef))?.workspaceId ?? null
    );
  return null;
}

export async function listCredentials(
  ctx: ServiceContext,
  scope?: { scopeKind: string; scopeRef?: string | null }
): Promise<ServiceResult<CredentialDto[]>> {
  return ok((await ctx.store.listCredentials(scope)).map(toCredentialDto));
}

export async function createCredential(
  ctx: ServiceContext,
  body: unknown
): Promise<ServiceResult<CredentialDto>> {
  const parsed = parseCreateCredentialRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const req = parsed.value;
  const { name, type, scope } = req;
  const scopeKind = scope.kind;
  const scopeRef =
    scope.kind === "project"
      ? scope.projectId
      : scope.kind === "workspace"
      ? scope.workspaceId
      : null;
  const providerBacked = "providerRef" in req;
  // The built-in store needs a key to encrypt; a provider-backed credential
  // stores nothing, so it does not.
  if (!providerBacked && ctx.secretKey === undefined) {
    return fail({
      kind: "conflict",
      message: "credentials are not configured (set FW_SECRET_KEY)",
      code: "credentials.notConfigured",
    });
  }
  if (
    scope.kind === "project" &&
    (await ctx.store.getProject(scope.projectId)) === null
  ) {
    return fail({
      kind: "not_found",
      message: "project not found",
      code: "projects.notFound",
    });
  }
  if (
    scope.kind === "workspace" &&
    (await ctx.store.getWorkspace(scope.workspaceId)) === null
  ) {
    return fail({
      kind: "not_found",
      message: "workspace not found",
      code: "workspaces.notFound",
    });
  }
  if (
    (await ctx.store.getCredentialByName(scopeKind, scopeRef, name)) !== null
  ) {
    return fail({
      kind: "conflict",
      message: `credential "${name}" already exists in this scope`,
      code: "credentials.alreadyExists",
      params: { name },
    });
  }
  const id = newId("cred", 6);
  const createdAt = now(ctx);
  const auditWorkspaceId = await credentialWorkspaceId(ctx, {
    scopeKind,
    scopeRef,
  });
  const labels =
    req.allowedWorkerLabels !== undefined && req.allowedWorkerLabels.length > 0
      ? req.allowedWorkerLabels
      : null;
  if ("providerRef" in req) {
    // External provider: nothing is stored in FlowWright — only the reference.
    await ctx.store.createCredential({
      id,
      name,
      type,
      scopeKind,
      scopeRef,
      provider: req.provider,
      valueEnc: null,
      providerRef: req.providerRef,
      allowedWorkerLabels: labels,
      createdAt,
    });
    await recordAudit(
      ctx,
      "credential.create",
      id,
      {
        name,
        type,
        scope: credentialScopeLabel({ scopeKind, scopeRef }),
        provider: req.provider,
        ...(labels ? { allowedWorkerLabels: labels } : {}),
      },
      auditWorkspaceId
    );
  } else {
    // Built-in store: serialize the typed value (raw string, or JSON for
    // multi-field types) and encrypt before it touches the store.
    const plaintext = credentialPlaintext(req);
    await ctx.store.createCredential({
      id,
      name,
      type,
      scopeKind,
      scopeRef,
      provider: "builtin",
      valueEnc: encryptSecret(ctx.secretKey!, plaintext),
      allowedWorkerLabels: labels,
      createdAt,
    });
    await recordAudit(
      ctx,
      "credential.create",
      id,
      {
        name,
        type,
        scope: credentialScopeLabel({ scopeKind, scopeRef }),
        provider: "builtin",
        ...(labels ? { allowedWorkerLabels: labels } : {}),
      },
      auditWorkspaceId
    ); // never the value
  }
  const created = await ctx.store.getCredential(id);
  return ok(
    created
      ? toCredentialDto(created)
      : {
          id,
          name,
          type,
          scopeKind,
          scopeRef,
          provider: "builtin",
          allowedWorkerLabels: labels,
          createdAt,
          updatedAt: createdAt,
          lastUsedAt: null,
        }
  );
}

/** Restrict (or unrestrict) which worker labels may use a credential. */
export async function setCredentialWorkerLabels(
  ctx: ServiceContext,
  id: string,
  body: unknown
): Promise<ServiceResult<CredentialDto>> {
  const cred = await ctx.store.getCredential(id);
  if (cred === null)
    return fail({
      kind: "not_found",
      message: "credential not found",
      code: "credentials.notFound",
    });
  const parsed = parseCredentialWorkerLabelsRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  const labels = parsed.value.allowedWorkerLabels ?? null;
  const normalized = labels !== null && labels.length > 0 ? labels : null;
  await ctx.store.setCredentialWorkerLabels(id, normalized, now(ctx));
  await recordAudit(
    ctx,
    "credential.scope.update",
    id,
    {
      name: cred.name,
      scope: credentialScopeLabel(cred),
      allowedWorkerLabels: normalized,
    },
    await credentialWorkspaceId(ctx, cred)
  );
  const updated = await ctx.store.getCredential(id);
  return ok(
    updated
      ? toCredentialDto(updated)
      : toCredentialDto({ ...cred, allowedWorkerLabels: normalized })
  );
}

export async function deleteCredential(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<{ deleted: boolean }>> {
  const cred = await ctx.store.getCredential(id);
  const deleted = await ctx.store.deleteCredential(id);
  if (deleted && cred !== null)
    await recordAudit(
      ctx,
      "credential.delete",
      id,
      { name: cred.name, type: cred.type, scope: credentialScopeLabel(cred) },
      await credentialWorkspaceId(ctx, cred)
    );
  return ok({ deleted });
}

/** Replace a credential's value (rotation), keeping its stable id. */
export async function rotateCredential(
  ctx: ServiceContext,
  id: string,
  body: unknown
): Promise<ServiceResult<CredentialDto>> {
  if (ctx.secretKey === undefined)
    return fail({
      kind: "conflict",
      message: "credentials are not configured (set FW_SECRET_KEY)",
      code: "credentials.notConfigured",
    });
  const cred = await ctx.store.getCredential(id);
  if (cred === null)
    return fail({
      kind: "not_found",
      message: "credential not found",
      code: "credentials.notFound",
    });
  const parsed = parseRotateCredentialRequest(body);
  if (!parsed.ok) return fail({ kind: "invalid", message: parsed.error.error });
  if (cred.provider !== "builtin")
    return fail({
      kind: "conflict",
      message: `"${cred.name}" is backed by the ${cred.provider} provider — rotate it there, or delete and recreate it`,
      code: "credentials.providerBacked",
      params: { provider: cred.provider },
    });
  if (parsed.value.type !== cred.type)
    return fail({
      kind: "invalid",
      message: `cannot change credential type (stored type is "${cred.type}")`,
      code: "credentials.typeMismatch",
      params: { type: cred.type },
    });
  const at = now(ctx);
  await ctx.store.updateCredentialValue(
    id,
    encryptSecret(ctx.secretKey, credentialPlaintext(parsed.value)),
    at
  );
  await recordAudit(
    ctx,
    "credential.rotate",
    id,
    { name: cred.name, type: cred.type, scope: credentialScopeLabel(cred) },
    await credentialWorkspaceId(ctx, cred)
  ); // never the value
  const updated = await ctx.store.getCredential(id);
  return ok(
    updated
      ? toCredentialDto(updated)
      : toCredentialDto({ ...cred, updatedAt: at, lastRotatedAt: at })
  );
}

/**
 * Full operability view for one credential: metadata + dependents (the
 * projects/stages that have used it, derived from `credential.use` audit) + the
 * credential's complete audit trail. Never exposes the value.
 */
export async function getCredentialDetail(
  ctx: ServiceContext,
  id: string
): Promise<ServiceResult<CredentialDetailDto>> {
  const cred = await ctx.store.getCredential(id);
  if (cred === null)
    return fail({
      kind: "not_found",
      message: "credential not found",
      code: "credentials.notFound",
    });
  const audit = await ctx.store.listAudit({ target: id });
  const byProject = new Map<
    string,
    { stages: Set<string>; lastUsedAt: number }
  >();
  for (const e of audit) {
    if (e.action !== "credential.use") continue;
    const d = e.details;
    if (d === null || typeof d !== "object") continue;
    const rec = d as Record<string, unknown>;
    const projectId =
      typeof rec["projectId"] === "string" ? rec["projectId"] : null;
    if (projectId === null) continue;
    const entry = byProject.get(projectId) ?? {
      stages: new Set<string>(),
      lastUsedAt: 0,
    };
    if (typeof rec["stageId"] === "string") entry.stages.add(rec["stageId"]);
    entry.lastUsedAt = Math.max(entry.lastUsedAt, e.at);
    byProject.set(projectId, entry);
  }
  const dependents = (
    await Promise.all(
      [...byProject.entries()].map(async ([projectId, v]) => ({
        projectId,
        projectName: (await ctx.store.getProject(projectId))?.name ?? null,
        stages: [...v.stages].sort(),
        lastUsedAt: v.lastUsedAt,
      }))
    )
  ).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  return ok({ credential: toCredentialDto(cred), dependents, audit });
}

/**
 * Re-encrypt all built-in stored credentials from the active
 * root key to `newKey`. After this returns the stored blobs are encrypted
 * under `newKey`; the operator must swap `FW_SECRET_KEY` and restart. Undecryptable
 * blobs are reported, not fatal.
 */
export async function reencryptStoredCredentials(
  ctx: ServiceContext,
  newKey: Buffer
): Promise<ServiceResult<KeyRotationReport>> {
  if (ctx.secretKey === undefined)
    return fail({
      kind: "conflict",
      message: "credentials are not configured (set FW_SECRET_KEY)",
      code: "credentials.notConfigured",
    });
  const report = await reencryptAll(ctx.store, ctx.secretKey, newKey);
  await recordAudit(ctx, "credential.key_rotate", "*", {
    credentialsRotated: report.credentials.rotated,
    credentialFailures: report.credentials.failed.length,
    mfaRotated: report.mfa.rotated,
  });
  return ok(report);
}
