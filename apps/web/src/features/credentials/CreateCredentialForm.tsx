/**
 * Typed credential create form. The value fields switch by type:
 * secretText/secretFile take a single value; usernamePassword takes two;
 * sshPrivateKey takes a key + optional passphrase. Values are write-only.
 */
import { useState } from "react";
import { KeyRound, Lock, X } from "lucide-react";
import type {
  ProjectWithStatusDto,
  WorkspaceWithRoleDto,
} from "@flowwright/api-contract";
import { Select } from "../../shared/ui/Select";
import { RevealInput } from "../../shared/ui/RevealInput";
import { Button } from "../../shared/ui/Button";
import { useTranslation } from "react-i18next";

export type CredType =
  | "secretText"
  | "secretFile"
  | "usernamePassword"
  | "sshPrivateKey";

type Source = "builtin" | "env" | "file" | "vault";

// i18n-ignore -- technical examples intentionally use protocol and configuration syntax.
const CREDENTIAL_NAME_EXAMPLE = "npm-token";
// i18n-ignore -- OpenSSH key delimiters are a fixed file format.
const SSH_KEY_EXAMPLE = "-----BEGIN OPENSSH PRIVATE KEY-----";
// i18n-ignore -- worker labels are user-defined technical identifiers.
const WORKER_LABELS_EXAMPLE = "prod, gpu";

export function CreateCredentialForm({
  projects,
  workspaces = [],
  pending,
  onSubmit,
  onCancel,
  fixedWorkspace,
  fixedProject,
}: {
  projects: ProjectWithStatusDto[];
  workspaces?: WorkspaceWithRoleDto[];
  pending: boolean;
  onSubmit: (body: Record<string, unknown>) => void;
  onCancel: () => void;
  /** When set, the credential is scoped to this workspace: the scope picker is
   * hidden and no `scope` is sent (the workspace-scoped endpoint infers it). */
  fixedWorkspace?: { id: string; name: string };
  /** When set, the credential is scoped to this project: the scope picker is
   * hidden and a fixed project `scope` is sent (the generic endpoint needs it). */
  fixedProject?: { id: string; name: string };
}): JSX.Element {
  const { t } = useTranslation(["credentials", "common"]);
  const typeOptions = [
    { value: "secretText", label: t("types.secretText") },
    { value: "usernamePassword", label: t("types.usernamePassword") },
    { value: "sshPrivateKey", label: t("types.sshPrivateKey") },
    { value: "secretFile", label: t("types.secretFile") },
  ];
  const sourceOptions = [
    { value: "builtin", label: t("form.sourceBuiltin") },
    { value: "env", label: t("form.sourceEnvironment") },
    { value: "file", label: t("form.sourceFile") },
    { value: "vault", label: t("form.sourceVault") },
  ];
  const providerRefHints: Record<Exclude<Source, "builtin">, string> = {
    env: t("form.providerHintEnvironment"),
    file: t("form.providerHintFile"),
    vault: t("form.providerHintVault"),
  };
  const wsList = workspaces;
  const [name, setName] = useState("");
  const [type, setType] = useState<CredType>("secretText");
  const [source, setSource] = useState<Source>("builtin");
  const [providerRef, setProviderRef] = useState("");
  const [scopeKind, setScopeKind] = useState<
    "instance" | "project" | "workspace"
  >(projects.length > 0 ? "project" : "instance");
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");
  const [workspaceId, setWorkspaceId] = useState(wsList[0]?.id ?? "");
  const [value, setValue] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [workerLabels, setWorkerLabels] = useState("");

  const scopeFixed = fixedWorkspace !== undefined || fixedProject !== undefined;
  const scopeValid =
    scopeFixed ||
    scopeKind === "instance" ||
    (scopeKind === "project" ? projectId !== "" : workspaceId !== "");
  const valueValid =
    source !== "builtin"
      ? providerRef.trim() !== ""
      : type === "usernamePassword"
      ? username !== "" && password !== ""
      : type === "sshPrivateKey"
      ? privateKey !== ""
      : value !== "";
  const valid = name.trim() !== "" && scopeValid && valueValid;

  function submit(e: React.FormEvent): void {
    e.preventDefault();
    if (!valid) return;
    const scope =
      scopeKind === "project"
        ? { kind: "project", projectId }
        : scopeKind === "workspace"
        ? { kind: "workspace", workspaceId }
        : { kind: "instance" };
    const labels = workerLabels
      .split(",")
      .map((l) => l.trim())
      .filter((l) => l !== "");
    // A workspace-scoped endpoint infers scope from its URL — don't send one. A
    // fixed project uses the generic endpoint, so send its explicit scope.
    const effectiveScope = fixedWorkspace
      ? undefined
      : fixedProject
      ? { kind: "project", projectId: fixedProject.id }
      : scope;
    const base = {
      name: name.trim(),
      type,
      ...(effectiveScope ? { scope: effectiveScope } : {}),
      ...(labels.length > 0 ? { allowedWorkerLabels: labels } : {}),
    };
    if (source !== "builtin") {
      onSubmit({ ...base, provider: source, providerRef: providerRef.trim() });
      return;
    }
    const body =
      type === "usernamePassword"
        ? { ...base, username, password }
        : type === "sshPrivateKey"
        ? { ...base, privateKey, ...(passphrase !== "" ? { passphrase } : {}) }
        : { ...base, value };
    onSubmit(body);
  }

  return (
    <form className="fmodal cred-form" onSubmit={submit}>
      <div className="fmodal-head">
        <span className="fmodal-glyph" aria-hidden="true">
          <KeyRound className="icon" />
        </span>
        <h3 className="fmodal-title" id="cred-create-title">
          {t("new")}
        </h3>
        <button
          type="button"
          className="fmodal-x"
          onClick={onCancel}
          aria-label={t("common:actions.close")}
        >
          <X className="icon" aria-hidden="true" />
        </button>
      </div>
      <div className="fmodal-body">
        <label className="field">
          <span>{t("form.name")}</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={CREDENTIAL_NAME_EXAMPLE}
            aria-label={t("form.nameLabel")}
          />
          <span className="field-hint">
            {t("form.referenceHint", {
              name: name.trim() || CREDENTIAL_NAME_EXAMPLE,
            })}
          </span>
        </label>

        <div className="fmodal-grid">
          <label className="field">
            <span>{t("form.type")}</span>
            <Select
              ariaLabel={t("form.typeLabel")}
              options={typeOptions}
              value={type}
              onChange={(v) => setType(v as CredType)}
            />
          </label>
          <label className="field">
            <span>{t("form.source")}</span>
            <Select
              ariaLabel={t("form.sourceLabel")}
              options={sourceOptions}
              value={source}
              onChange={(v) => setSource(v as Source)}
            />
          </label>
        </div>
        {source !== "builtin" && (
          <span className="field-hint" style={{ marginTop: -6 }}>
            {t("form.external")}
          </span>
        )}

        {fixedWorkspace ? (
          <div className="field">
            <span>{t("form.scope")}</span>
            <div className="cred-fixed-scope">
              {t("scope.workspace", { name: fixedWorkspace.name })}
            </div>
          </div>
        ) : fixedProject ? (
          <div className="field">
            <span>{t("form.scope")}</span>
            <div className="cred-fixed-scope">
              {t("scope.project", { name: fixedProject.name })}
            </div>
          </div>
        ) : (
          <div className="field">
            <span>{t("form.scope")}</span>
            <div className="cred-scope">
              <Select
                ariaLabel={t("form.scopeLabel")}
                options={[
                  { value: "project", label: t("form.project") },
                  ...(wsList.length > 0
                    ? [{ value: "workspace", label: t("form.workspace") }]
                    : []),
                  { value: "instance", label: t("form.instance") },
                ]}
                value={scopeKind}
                onChange={(v) =>
                  setScopeKind(v as "instance" | "project" | "workspace")
                }
              />
              {scopeKind === "project" && (
                <Select
                  ariaLabel={t("form.project")}
                  placeholder={
                    projects.length
                      ? t("form.selectProject")
                      : t("form.noProjects")
                  }
                  searchable
                  options={projects.map((p) => ({
                    value: p.id,
                    label: p.name,
                  }))}
                  value={projectId}
                  onChange={setProjectId}
                />
              )}
              {scopeKind === "workspace" && (
                <Select
                  ariaLabel={t("form.workspace")}
                  placeholder={
                    wsList.length
                      ? t("form.selectWorkspace")
                      : t("form.noWorkspaces")
                  }
                  searchable
                  options={wsList.map((w) => ({ value: w.id, label: w.name }))}
                  value={workspaceId}
                  onChange={setWorkspaceId}
                />
              )}
            </div>
          </div>
        )}

        {source !== "builtin" ? (
          <label className="field">
            <span>{t("form.reference")}</span>
            <input
              value={providerRef}
              onChange={(e) => setProviderRef(e.target.value)}
              aria-label={t("form.providerReference")}
              placeholder={providerRefHints[source]}
              autoComplete="off"
            />
            <span className="field-hint">{providerRefHints[source]}</span>
          </label>
        ) : type === "usernamePassword" ? (
          <>
            <label className="field">
              <span>{t("form.username")}</span>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                aria-label={t("form.username")}
                autoComplete="off"
              />
            </label>
            <div className="field">
              <span>{t("form.password")}</span>
              <RevealInput
                value={password}
                onChange={setPassword}
                ariaLabel={t("form.password")}
              />
            </div>
          </>
        ) : type === "sshPrivateKey" ? (
          <>
            <label className="field">
              <span>{t("form.privateKey")}</span>
              <textarea
                rows={5}
                value={privateKey}
                onChange={(e) => setPrivateKey(e.target.value)}
                aria-label={t("form.sshKey")}
                placeholder={SSH_KEY_EXAMPLE}
              />
            </label>
            <div className="field">
              <span>
                {t("form.passphrase")}{" "}
                <span className="field-opt">({t("form.optional")})</span>
              </span>
              <RevealInput
                value={passphrase}
                onChange={setPassphrase}
                ariaLabel={t("form.passphrase")}
              />
            </div>
          </>
        ) : type === "secretFile" ? (
          <label className="field">
            <span>{t("form.fileContents")}</span>
            <textarea
              rows={5}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              aria-label={t("form.fileContents")}
              placeholder={t("form.fileContentsPlaceholder")}
            />
          </label>
        ) : (
          <div className="field">
            <span>{t("form.value")}</span>
            <RevealInput
              value={value}
              onChange={setValue}
              ariaLabel={t("form.value")}
            />
          </div>
        )}
        {source === "builtin" && (
          <span className="fmodal-note">
            <Lock className="icon" aria-hidden="true" />
            {t("form.writeOnly")}
          </span>
        )}

        <label className="field">
          <span>
            {t("form.workerLabels")}{" "}
            <span className="field-opt">{t("form.optional")}</span>
          </span>
          <input
            value={workerLabels}
            onChange={(e) => setWorkerLabels(e.target.value)}
            aria-label={t("form.allowedLabels")}
            placeholder={WORKER_LABELS_EXAMPLE}
            autoComplete="off"
          />
          <span className="field-hint">{t("form.labelsHint")}</span>
        </label>
      </div>

      <div className="fmodal-foot">
        <Button variant="secondary" onClick={onCancel}>
          {t("common:actions.cancel")}
        </Button>
        <Button type="submit" variant="primary" disabled={!valid || pending}>
          {pending ? t("form.creating") : t("form.create")}
        </Button>
      </div>
    </form>
  );
}
