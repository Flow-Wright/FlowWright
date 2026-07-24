/** Email delivery (SMTP): the fleet-default outbound mail transport for
 * notifications and address verification. Admin-only; the password
 * is write-only and never returned. File-managed config is read-only here. Saves
 * apply live — no restart. Reuses the outbound-proxy `op-*` card styles. */
import { useEffect, useState } from "react";
import {
  useSmtpConfigQuery,
  useUpdateSmtpConfigMutation,
  useDeleteSmtpConfigMutation,
  useTestSmtpConfigMutation,
} from "../../shared/lib/query";
import type { UpdateSmtpConfigBody } from "../../shared/lib/api";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Switch } from "../../shared/ui/Switch";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";

function WarnIcon(): JSX.Element {
  return (
    <svg className="op-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  );
}

function CheckIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

export function EmailSettings(): JSX.Element | null {
  const { t } = useTranslation(["settings", "common"]);
  const emailQuery = useSmtpConfigQuery();
  const email = emailQuery.data;
  const update = useUpdateSmtpConfigMutation();
  const del = useDeleteSmtpConfigMutation();
  const test = useTestSmtpConfigMutation();
  const confirm = useConfirm();

  const fileManaged = email?.source === "file";
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [host, setHost] = useState("");
  const [port, setPort] = useState("587");
  const [tls, setTls] = useState<"starttls" | "tls" | "none">("starttls");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState(""); // write-only: never seeded from the server
  const [clearPassword, setClearPassword] = useState(false);
  const [from, setFrom] = useState("");
  const [replyTo, setReplyTo] = useState("");
  const [externalBaseUrl, setExternalBaseUrl] = useState("");
  const [testTo, setTestTo] = useState("");
  const [result, setResult] = useState<{ ok: boolean; error?: string } | null>(null);

  // Seed the form from the server (never the password).
  useEffect(() => {
    if (email === undefined) return;
    setEnabled(email.enabled);
    setHost(email.host ?? "");
    setPort(String(email.port));
    setTls(email.tls);
    setUsername(email.username ?? "");
    setFrom(email.from ?? "");
    setReplyTo(email.replyTo ?? "");
    setExternalBaseUrl(email.externalBaseUrl ?? "");
    setPassword("");
    setClearPassword(false);
  }, [email]);

  if (emailQuery.isError) return null; // non-admins can't read it; hide the section

  const body = (): UpdateSmtpConfigBody => ({
    enabled,
    host: host.trim(),
    port: Number(port) || 587,
    tls,
    username: username.trim(),
    ...(password !== "" ? { password } : {}),
    ...(clearPassword ? { clearPassword: true } : {}),
    from: from.trim(),
    replyTo: replyTo.trim(),
    externalBaseUrl: externalBaseUrl.trim(),
  });

  async function save(): Promise<void> {
    if (!(await confirm({ title: t("email.saveTitle"), body: t("email.saveBody") }))) return;
    update.mutate(body(), { onSuccess: () => { setPassword(""); setClearPassword(false); } });
  }

  async function disable(): Promise<void> {
    if (!(await confirm({ title: t("email.disableTitle"), body: t("email.disableBody"), danger: true, confirmLabel: t("email.disable") }))) return;
    del.mutate();
  }

  async function runTest(): Promise<void> {
    setResult(null);
    try {
      await test.mutateAsync(testTo.trim());
      setResult({ ok: true });
    } catch (e) {
      setResult({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  const busy = update.isPending || del.isPending;
  const rev = email?.configuredRevision;

  return (
    <section className="op-card">
      <div className="op-head" onClick={() => setOpen((v) => !v)}>
        <div className="op-head-main">
          <div className="op-title-row">
            <h3>{t("email.title")}</h3>
            {email?.source !== undefined && email.source !== "default" && (
              <span className="op-rev">{email.source}{rev != null ? ` · rev ${rev}` : ""}</span>
            )}
          </div>
          <p className="op-desc">
            <span className={`op-pill ${email?.enabled ? "on" : "off"}`}>
              <span className="op-pill-dot" />
              {email?.enabled ? t("email.on") : t("email.off")}
            </span>
            {t("email.help")}
          </p>
        </div>
        <div className="op-head-actions">
          <Switch checked={enabled} disabled={fileManaged} onChange={setEnabled} label={t("email.enable")} />
          <button
            type="button"
            className="op-collapse"
            aria-expanded={open}
            aria-label={t("email.title")}
            onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
          >
            <ChevronDown className={`icon set-caret ${open ? "open" : ""}`} aria-hidden="true" />
          </button>
        </div>
      </div>

      {fileManaged && <div className="op-note">{t("email.fileSource")}</div>}

      {open && (
        <>
      <div className="op-body">
        <div className="op-grid">
          <div className="op-field">
            <label className="op-label" htmlFor="em-host">{t("email.host")}</label>
            {/* i18n-ignore -- locale-neutral SMTP host example */}
            <input id="em-host" value={host} disabled={fileManaged} placeholder="smtp.example.com" onChange={(e) => setHost(e.target.value)} />
          </div>
          <div className="op-field">
            <label className="op-label" htmlFor="em-port">{t("email.port")}</label>
            <input id="em-port" type="number" value={port} disabled={fileManaged} placeholder="587" onChange={(e) => setPort(e.target.value)} />
          </div>
        </div>
        <div className="op-field">
          <label className="op-label" htmlFor="em-tls">{t("email.tls")}</label>
          <select id="em-tls" value={tls} disabled={fileManaged} onChange={(e) => setTls(e.target.value as "starttls" | "tls" | "none")}>
            <option value="starttls">{t("email.tlsStarttls")}</option>
            <option value="tls">{t("email.tlsImplicit")}</option>
            <option value="none">{t("email.tlsNone")}</option>
          </select>
        </div>
        <div className="op-grid">
          <div className="op-field">
            <label className="op-label" htmlFor="em-user">{t("email.username")}</label>
            <input id="em-user" value={username} disabled={fileManaged} placeholder={t("email.usernamePlaceholder")} onChange={(e) => setUsername(e.target.value)} />
          </div>
          <div className="op-field">
            <label className="op-label" htmlFor="em-pass">{t("email.password")}</label>
            <input
              id="em-pass"
              type="password"
              value={password}
              disabled={fileManaged || clearPassword}
              placeholder={email?.hasPassword ? t("email.passwordSet") : t("email.passwordPlaceholder")}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        </div>
        {email?.hasPassword === true && !fileManaged && (
          <label className="op-check">
            <input type="checkbox" checked={clearPassword} onChange={(e) => { setClearPassword(e.target.checked); if (e.target.checked) setPassword(""); }} />
            <span className="op-check-label">{t("email.clearPassword")}</span>
          </label>
        )}
        <div className="op-grid">
          <div className="op-field">
            <label className="op-label" htmlFor="em-from">{t("email.from")}</label>
            {/* i18n-ignore -- locale-neutral email address example */}
            <input id="em-from" value={from} disabled={fileManaged} placeholder="FlowWright <no-reply@example.com>" onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="op-field">
            <label className="op-label" htmlFor="em-reply">{t("email.replyTo")}</label>
            {/* i18n-ignore -- locale-neutral email address example */}
            <input id="em-reply" value={replyTo} disabled={fileManaged} placeholder="support@example.com" onChange={(e) => setReplyTo(e.target.value)} />
          </div>
        </div>
        <div className="op-field">
          <label className="op-label" htmlFor="em-base">{t("email.externalBaseUrl")}</label>
          <p className="op-sub">{t("email.externalBaseUrlHelp")}</p>
          {/* i18n-ignore -- locale-neutral URL example */}
          <input id="em-base" value={externalBaseUrl} disabled={fileManaged} placeholder="https://flowwright.example.com" onChange={(e) => setExternalBaseUrl(e.target.value)} />
        </div>
      </div>

      {!fileManaged && (
        <div className="op-actions">
          <button type="button" className="op-save" disabled={busy} onClick={() => void save()}>
            {busy ? t("common:actions.saving") : t("email.save")}
          </button>
          {email?.enabled === true && (
            <button type="button" className="op-disable" disabled={busy} onClick={() => void disable()}>{t("email.disable")}</button>
          )}
        </div>
      )}

      <div className="op-test">
        <div className="op-label">{t("email.testTitle")}</div>
        <p className="op-sub">{t("email.testHelp")}</p>
        <div className="op-test-row">
          {/* i18n-ignore -- locale-neutral email address example */}
          <input aria-label={t("email.testRecipient")} value={testTo} placeholder="you@example.com" onChange={(e) => setTestTo(e.target.value)} />
          <button type="button" className="op-test-btn" disabled={test.isPending || testTo.trim() === "" || email?.enabled !== true} onClick={() => void runTest()}>
            {test.isPending ? t("email.testing") : t("email.test")}
          </button>
        </div>
        {result !== null && (
          <div className={`op-result ${result.ok ? "ok" : "fail"}`} role="status">
            {result.ok ? <CheckIcon /> : <WarnIcon />}
            <span>{result.ok ? t("email.testOk", { to: testTo.trim() }) : t("email.testFail", { error: result.error ?? "" })}</span>
          </div>
        )}
      </div>
        </>
      )}
    </section>
  );
}
