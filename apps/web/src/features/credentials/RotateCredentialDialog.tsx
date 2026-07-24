/**
 * Rotate a credential's value, keeping its stable id. The value fields
 * match the credential's existing type — the type itself cannot change here.
 */
import { useState } from "react";
import { RefreshCw, X } from "lucide-react";
import type { CredentialDto } from "@flowwright/api-contract";
import { useRotateCredentialMutation } from "../../shared/lib/query";
import { RevealInput } from "../../shared/ui/RevealInput";
import { Button } from "../../shared/ui/Button";
import { useTranslation } from "react-i18next";

export function RotateCredentialDialog({ credential, onClose }: { credential: CredentialDto; onClose: () => void }): JSX.Element {
  const { t: tr } = useTranslation(["credentials", "common"]);
  const rotate = useRotateCredentialMutation(credential.id, onClose);
  const [value, setValue] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [passphrase, setPassphrase] = useState("");

  const t = credential.type;
  const valid = t === "usernamePassword" ? username !== "" && password !== "" : t === "sshPrivateKey" ? privateKey !== "" : value !== "";

  function submit(e: React.FormEvent): void {
    e.preventDefault();
    if (!valid) return;
    const body =
      t === "usernamePassword"
        ? { type: t, username, password }
        : t === "sshPrivateKey"
          ? { type: t, privateKey, ...(passphrase !== "" ? { passphrase } : {}) }
          : { type: t, value };
    rotate.mutate(body);
  }

  return (
    <form className="fmodal cred-form" onSubmit={submit}>
      <div className="fmodal-head">
        <span className="fmodal-glyph" aria-hidden="true">
          <RefreshCw className="icon" />
        </span>
        <h3 className="fmodal-title" id="cred-rotate-title">
          {tr("rotateDialog.title", { name: credential.name })}
        </h3>
        <button
          type="button"
          className="fmodal-x"
          onClick={onClose}
          aria-label={tr("common:actions.close")}
        >
          <X className="icon" aria-hidden="true" />
        </button>
      </div>
      <div className="fmodal-body">
        <p className="meta">{tr("rotateDialog.description")}</p>

        {t === "usernamePassword" ? (
          <>
            <label className="field"><span>{tr("rotateDialog.newUsername")}</span><input value={username} onChange={(e) => setUsername(e.target.value)} aria-label={tr("rotateDialog.newUsername")} autoComplete="off" /></label>
            <div className="field"><span>{tr("rotateDialog.newPassword")}</span><RevealInput value={password} onChange={setPassword} ariaLabel={tr("rotateDialog.newPassword")} /></div>
          </>
        ) : t === "sshPrivateKey" ? (
          <>
            <label className="field"><span>{tr("rotateDialog.newPrivateKey")}</span><textarea rows={5} value={privateKey} onChange={(e) => setPrivateKey(e.target.value)} aria-label={tr("rotateDialog.newSshKey")} /></label>
            <div className="field"><span>{tr("form.passphrase")} <span className="field-opt">({tr("form.optional")})</span></span><RevealInput value={passphrase} onChange={setPassphrase} ariaLabel={tr("rotateDialog.newPassphrase")} /></div>
          </>
        ) : t === "secretFile" ? (
          <label className="field"><span>{tr("rotateDialog.newValue")}</span><textarea rows={5} value={value} onChange={(e) => setValue(e.target.value)} aria-label={tr("rotateDialog.newFile")} /></label>
        ) : (
          <div className="field"><span>{tr("rotateDialog.newValue")}</span><RevealInput value={value} onChange={setValue} ariaLabel={tr("rotateDialog.newValue")} /></div>
        )}
      </div>

      <div className="fmodal-foot">
        <Button variant="secondary" onClick={onClose}>{tr("actions.cancel", { ns: "common" })}</Button>
        <Button type="submit" variant="primary" disabled={!valid || rotate.isPending}>{rotate.isPending ? tr("rotateDialog.rotating") : tr("rotate")}</Button>
      </div>
    </form>
  );
}
