/** Outbound proxy: the fleet-default egress proxy for FlowWright-owned
 * platform traffic (source control, Vault, S3, Git checkout). It is NOT injected
 * into pipeline commands. Admin-only; the password is write-only and never
 * returned. File-managed config is read-only here. Changes need a restart. */
import { useEffect, useState } from "react";
import {
  useOutboundProxyQuery,
  useUpdateOutboundProxyMutation,
  useDeleteOutboundProxyMutation,
  useTestOutboundProxyMutation,
} from "../../shared/lib/query";
import { ChevronDown } from "lucide-react";
import { useConfirm } from "../../shared/ui/ConfirmDialog";
import { Switch } from "../../shared/ui/Switch";
import type { OutboundProxyTestResultDto } from "@flowwright/api-contract";
import type { UpdateOutboundProxyConfigBody } from "../../shared/lib/api";
import { useTranslation } from "react-i18next";

/** Split a textarea into trimmed, non-empty bypass entries. */
function parseNoProxy(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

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

export function OutboundProxySettings(): JSX.Element | null {
  const { t } = useTranslation(["settings", "common"]);
  const proxyQuery = useOutboundProxyQuery();
  const proxy = proxyQuery.data;
  const update = useUpdateOutboundProxyMutation();
  const del = useDeleteOutboundProxyMutation();
  const test = useTestOutboundProxyMutation();
  const confirm = useConfirm();

  const fileManaged = proxy?.source === "file";
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState(""); // write-only: never seeded from the server
  const [clearPassword, setClearPassword] = useState(false);
  const [noProxy, setNoProxy] = useState("");
  const [destination, setDestination] = useState("");
  const [result, setResult] = useState<OutboundProxyTestResultDto | null>(null);

  // Seed the form from the server (never the password).
  useEffect(() => {
    if (proxy === undefined) return;
    setEnabled(proxy.enabled);
    setUrl(proxy.url ?? "");
    setUsername(proxy.username ?? "");
    setNoProxy(proxy.noProxy.join("\n"));
    setPassword("");
    setClearPassword(false);
  }, [proxy]);

  if (proxyQuery.isError) return null; // non-admins can't read it; hide the section

  const body = (): UpdateOutboundProxyConfigBody => ({
    enabled,
    url: url.trim(),
    username: username.trim(),
    ...(password !== "" ? { password } : {}),
    ...(clearPassword ? { clearPassword: true } : {}),
    noProxy: parseNoProxy(noProxy),
  });

  async function save(): Promise<void> {
    // Enabling from off gets the stronger warning; any other save gets the generic confirm.
    if (enabled && !proxy?.enabled) {
      if (!(await confirm({ title: t("network.enableTitle"), body: t("network.enableBody"), confirmLabel: t("common:actions.save") }))) return;
    } else if (!(await confirm({ title: t("network.saveTitle"), body: t("network.saveBody") }))) return;
    update.mutate(body(), { onSuccess: () => { setPassword(""); setClearPassword(false); } });
  }

  async function disable(): Promise<void> {
    if (!(await confirm({ title: t("network.disableTitle"), body: t("network.disableBody"), danger: true, confirmLabel: t("network.disable") }))) return;
    del.mutate();
  }

  async function runTest(): Promise<void> {
    setResult(null);
    const r = await test.mutateAsync({ ...body(), ...(destination.trim() !== "" ? { destination: destination.trim() } : {}) });
    setResult(r);
  }

  const busy = update.isPending || del.isPending;
  const rev = proxy?.configuredRevision;

  return (
    <section className="op-card">
      <div className="op-head" onClick={() => setOpen((v) => !v)}>
        <div className="op-head-main">
          <div className="op-title-row">
            <h3>{t("network.title")}</h3>
            {proxy?.source !== undefined && proxy.source !== "default" && (
              <span className="op-rev">{proxy.source}{rev != null ? ` · rev ${rev}` : ""}</span>
            )}
          </div>
          <p className="op-desc">
            <span className={`op-pill ${proxy?.enabled ? "on" : "off"}`}>
              <span className="op-pill-dot" />
              {proxy?.enabled ? t("network.on") : t("network.off")}
            </span>
            {t("network.help")}
          </p>
        </div>
        <div className="op-head-actions">
          <Switch checked={enabled} disabled={fileManaged} onChange={setEnabled} label={t("network.enable")} />
          <button
            type="button"
            className="op-collapse"
            aria-expanded={open}
            aria-label={t("network.title")}
            onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
          >
            <ChevronDown className={`icon set-caret ${open ? "open" : ""}`} aria-hidden="true" />
          </button>
        </div>
      </div>

      {proxy?.restartRequired === true && (
        <div className="op-banner" role="alert">
          <WarnIcon />
          <span>{t("network.restartRequired", { configured: proxy.configuredRevision, active: proxy.activeRevision })}</span>
        </div>
      )}

      {fileManaged && <div className="op-note">{t("network.fileSource")}</div>}

      {open && (
        <>
      <div className="op-body">
        <div className="op-field">
          <label className="op-label" htmlFor="op-url">{t("network.url")}</label>
          {/* i18n-ignore -- locale-neutral proxy URL example */}
          <input id="op-url" value={url} disabled={fileManaged} placeholder="https://proxy.corp.example:8443" onChange={(e) => setUrl(e.target.value)} />
        </div>
        <div className="op-grid">
          <div className="op-field">
            <label className="op-label" htmlFor="op-user">{t("network.username")}</label>
            <input id="op-user" value={username} disabled={fileManaged} placeholder={t("network.usernamePlaceholder")} onChange={(e) => setUsername(e.target.value)} />
          </div>
          <div className="op-field">
            <label className="op-label" htmlFor="op-pass">{t("network.password")}</label>
            <input
              id="op-pass"
              type="password"
              value={password}
              disabled={fileManaged || clearPassword}
              placeholder={proxy?.hasPassword ? t("network.passwordSet") : t("network.passwordPlaceholder")}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        </div>
        {proxy?.hasPassword === true && !fileManaged && (
          <label className="op-check">
            <input type="checkbox" checked={clearPassword} onChange={(e) => { setClearPassword(e.target.checked); if (e.target.checked) setPassword(""); }} />
            <span className="op-check-label">{t("network.clearPassword")}</span>
            <span className="op-check-hint">{t("network.clearPasswordHint")}</span>
          </label>
        )}
        <div className="op-field">
          <label className="op-label" htmlFor="op-bypass">{t("network.noProxyLabel")}</label>
          <p className="op-sub">{t("network.noProxyHelp")}</p>
          <textarea id="op-bypass" value={noProxy} disabled={fileManaged} rows={4} placeholder={t("network.noProxyPlaceholder")} onChange={(e) => setNoProxy(e.target.value)} />
        </div>
      </div>

      {!fileManaged && (
        <div className="op-actions">
          <button type="button" className="op-save" disabled={busy} onClick={() => void save()}>
            {busy ? t("common:actions.saving") : t("network.save")}
          </button>
          {proxy?.enabled === true && (
            <button type="button" className="op-disable" disabled={busy} onClick={() => void disable()}>{t("network.disable")}</button>
          )}
        </div>
      )}

      <div className="op-test">
        <div className="op-label">{t("network.testTitle")}</div>
        <p className="op-sub">{t("network.testHelp")}</p>
        <div className="op-test-row">
          {/* i18n-ignore -- locale-neutral destination URL example */}
          <input aria-label={t("network.testDestination")} value={destination} placeholder="https://example.com" onChange={(e) => setDestination(e.target.value)} />
          <button type="button" className="op-test-btn" disabled={test.isPending || url.trim() === ""} onClick={() => void runTest()}>
            {test.isPending ? t("network.testing") : t("network.test")}
          </button>
        </div>
        {result !== null && (
          <div className={`op-result ${result.success ? "ok" : "fail"}`} role="status">
            {result.success ? <CheckIcon /> : <WarnIcon />}
            <span>
              {result.success
                ? t("network.testOk", { host: result.destinationHost, routed: result.routed, ms: result.elapsedMs })
                : t("network.testFail", { host: result.destinationHost, routed: result.routed, category: result.category ?? "other" })}
            </span>
          </div>
        )}
      </div>
        </>
      )}
    </section>
  );
}
