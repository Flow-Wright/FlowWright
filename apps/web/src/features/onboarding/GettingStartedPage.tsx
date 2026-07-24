/**
 * Optional first-run "getting started" wizard — shown once, right after the first
 * admin claims their account (SetupPage routes here instead of `/`). It walks an
 * admin from a fresh instance to their first project by reusing the existing config,
 * source-control, and worker APIs. Everything here is optional and non-blocking:
 * every step can be skipped, "Skip configuration" bails to the workspace at any time,
 * and completion/dismissal is recorded instance-wide via `config.onboardingDismissed`.
 *
 * Non-admins that reach the route are redirected to their workspace. The route stays
 * reachable by direct URL afterwards (and from the projects empty state).
 *
 * Visuals reuse the setup card/stepper system (`.fw-setup__*`, see styles/auth.css)
 * but the multi-step content + "optional" framing distinguish it from the mandatory claim.
 */
import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { ArrowRight, Check, Server, GitBranch, ShieldCheck, KeyRound, Users, HardDrive } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  useConfigQuery,
  useMeQuery,
  useSourceControlProvidersQuery,
  useUpdateConfigMutation,
  useWorkersQuery,
  useWorkspacesQuery,
} from "../../shared/lib/query";
import { MascotImage } from "../../shared/ui/MascotImage";
import { Button } from "../../shared/ui/Button";
import { AddAppModal } from "../settings/SourceControlProviders";
import "../../styles/auth.css";

const TOTAL_STEPS = 5;
type Step = 1 | 2 | 3 | 4 | 5;

/** The slug the "go to workspace" actions target: the conventional `default`
 * workspace when present, else the first one the admin can see. */
function defaultWorkspaceSlug(workspaces: { slug: string }[] | undefined): string | null {
  if (workspaces === undefined || workspaces.length === 0) return null;
  return (workspaces.find((w) => w.slug === "default") ?? workspaces[0]!).slug;
}

export function GettingStartedPage(): JSX.Element {
  const { t } = useTranslation("onboarding");
  const navigate = useNavigate();
  const me = useMeQuery().data;
  const config = useConfigQuery().data;
  const workspaces = useWorkspacesQuery().data;
  const updateConfig = useUpdateConfigMutation();

  const [step, setStep] = useState<Step>(1);

  // Admin-only surface: mirror AdminShell — wait for `me`, then redirect non-admins.
  if (me === undefined) return <div className="fw-setup" role="status" aria-live="polite" />;
  if (me.role !== "admin") return <Navigate to="/" replace />;

  const wsSlug = defaultWorkspaceSlug(workspaces);
  const workspaceHome = wsSlug !== null ? `/w/${encodeURIComponent(wsSlug)}` : "/";

  // Record the one-time instance dismissal (best-effort — never block the exit) and leave.
  const leave = (to: string): void => {
    if (config?.onboardingDismissed !== true) updateConfig.mutate({ onboardingDismissed: true });
    navigate(to, { replace: true });
  };
  const advance = (): void => setStep((s) => (s < TOTAL_STEPS ? ((s + 1) as Step) : s));

  return (
    <div className="fw-setup">
      <div className="fw-setup__stage">
        <div className="fw-setup__mascot-wrap">
          <MascotImage alt={t("mascotAlt")} className="fw-setup__mascot" sizes="128px" />
        </div>

        <div className="fw-setup__card">
          <div className="fw-setup__eyebrow">{t("progress", { step, total: TOTAL_STEPS })}</div>

          {/* Compact dot stepper (reuses the setup dot/connector styles, no per-step labels). */}
          <ol className="fw-setup__steps" aria-label={t("stepperLabel")}>
            {Array.from({ length: TOTAL_STEPS }, (_, i) => {
              const n = i + 1;
              const cls = n < step ? "is-done" : n === step ? "is-active" : "is-idle";
              return (
                <li key={n} style={{ display: "contents" }}>
                  {i > 0 && <span className={`fw-setup__connector ${n <= step ? "is-done" : ""}`} />}
                  <span className={`fw-setup__dot ${cls}`} aria-current={n === step ? "step" : undefined}>
                    {n < step ? <Check className="icon" /> : n}
                  </span>
                </li>
              );
            })}
          </ol>

          {step === 1 && <BaseUrlStep onContinue={advance} onSkip={advance} />}
          {step === 2 && <ProviderStep onContinue={advance} onSkip={advance} />}
          {step === 3 && <ExecutionStep onContinue={advance} onSkip={advance} />}
          {step === 4 && <RecommendationsStep onContinue={advance} onSkip={advance} />}
          {step === 5 && <FinishStep workspaceHome={workspaceHome} onLeave={leave} />}

          <div className="gs-actions gs-actions--foot">
            {step > 1 && (
              <Button variant="ghost" size="sm" onClick={() => setStep((s) => ((s - 1) as Step))}>
                {t("back")}
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => leave(workspaceHome)}>
              {t("skipAll")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Shared per-step footer: a primary "continue" and a secondary "not now". */
function StepFooter({ onContinue, onSkip, continueLabel }: { onContinue: () => void; onSkip: () => void; continueLabel: string }): JSX.Element {
  const { t } = useTranslation("onboarding");
  return (
    <div className="gs-actions">
      <Button variant="secondary" onClick={onSkip}>{t("notNow")}</Button>
      <Button variant="primary" onClick={onContinue}>
        {continueLabel} <ArrowRight className="icon" aria-hidden="true" />
      </Button>
    </div>
  );
}

/** Step 1 — public base URL (first: callback/webhook URLs derive from it). */
function BaseUrlStep({ onContinue, onSkip }: { onContinue: () => void; onSkip: () => void }): JSX.Element {
  const { t } = useTranslation("onboarding");
  const config = useConfigQuery().data;
  const updateConfig = useUpdateConfigMutation();
  const detected = typeof window !== "undefined" ? window.location.origin : "";
  const stored = config?.infra?.externalBaseUrl ?? "";
  const [value, setValue] = useState(stored !== "" ? stored : detected);

  const save = (): void => {
    const next = value.trim();
    updateConfig.mutate(
      { externalBaseUrl: next === "" ? null : next },
      { onSuccess: () => onContinue() },
    );
  };
  const unchanged = value.trim() === stored;

  return (
    <form onSubmit={(e) => { e.preventDefault(); save(); }}>
      <h1 className="fw-setup__title">{t("baseUrl.title")}</h1>
      <div className="fw-setup__rule" />
      <p className="fw-setup__sub">{t("baseUrl.desc")}</p>

      <div className="fw-setup__field">
        <label htmlFor="gs-base-url">{t("baseUrl.label")}</label>
        <input
          id="gs-base-url"
          type="url"
          inputMode="url"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={detected}
          aria-describedby="gs-base-url-hint"
        />
        <p id="gs-base-url-hint" className="fw-setup__hint">{t("baseUrl.help")}</p>
      </div>

      {updateConfig.isError && <div className="fw-setup__error" role="alert">{t("baseUrl.saveError")}</div>}

      <div className="gs-actions">
        <Button variant="secondary" onClick={onSkip} disabled={updateConfig.isPending}>{t("notNow")}</Button>
        <Button variant="primary" type="submit" disabled={updateConfig.isPending || (unchanged && stored === "")}>
          {updateConfig.isPending ? t("baseUrl.saving") : unchanged ? t("continue") : t("baseUrl.save")}
          <ArrowRight className="icon" aria-hidden="true" />
        </Button>
      </div>
    </form>
  );
}

/** Step 2 — source-control provider (reuses the admin AddAppModal). */
function ProviderStep({ onContinue, onSkip }: { onContinue: () => void; onSkip: () => void }): JSX.Element {
  const { t } = useTranslation("onboarding");
  const config = useConfigQuery().data;
  const providers = useSourceControlProvidersQuery(true).data;
  const [adding, setAdding] = useState(false);
  const hasProvider = (providers?.length ?? 0) > 0;
  const baseUrlSet = (config?.infra?.externalBaseUrl ?? null) !== null;

  return (
    <div>
      <h1 className="fw-setup__title">{t("provider.title")}</h1>
      <div className="fw-setup__rule" />
      <p className="fw-setup__sub">{t("provider.desc")}</p>

      {!baseUrlSet && <div className="fw-setup__hint fw-setup__hint--warn" role="note">{t("provider.needsBaseUrl")}</div>}

      {hasProvider ? (
        <div className="fw-setup__confirm-note"><Check className="icon" aria-hidden="true" /> {t("provider.connected")}</div>
      ) : (
        <div className="gs-choices">
          <Button variant="secondary" onClick={() => setAdding(true)}>
            <GitBranch className="icon" aria-hidden="true" /> {t("provider.connect")}
          </Button>
        </div>
      )}

      <div className="gs-actions">
        <Button variant="secondary" onClick={onSkip}>{hasProvider ? t("provider.later") : t("provider.manual")}</Button>
        <Button variant="primary" onClick={onContinue}>
          {t("continue")} <ArrowRight className="icon" aria-hidden="true" />
        </Button>
      </div>

      {adding && <AddAppModal onClose={() => setAdding(false)} />}
    </div>
  );
}

/** Step 3 — execution readiness (auto-detected: internal pool or an external worker). */
function ExecutionStep({ onContinue, onSkip }: { onContinue: () => void; onSkip: () => void }): JSX.Element {
  const { t } = useTranslation("onboarding");
  const config = useConfigQuery().data;
  const workers = useWorkersQuery().data ?? [];
  const hasInternal = (config?.runtime.concurrency ?? 0) > 0;
  const hasExternal = workers.some((w) => w.status === "online" || w.status === "draining");
  const ready = hasInternal || hasExternal;

  return (
    <div>
      <h1 className="fw-setup__title">{t("execution.title")}</h1>
      <div className="fw-setup__rule" />
      <p className="fw-setup__sub">{ready ? t("execution.descReady") : t("execution.descNone")}</p>

      <div className={`gs-status ${ready ? "is-ok" : "is-warn"}`} role="status">
        <Server className="icon" aria-hidden="true" />
        <span>
          {ready
            ? hasInternal
              ? t("execution.internal", { count: config?.runtime.concurrency ?? 0 })
              : t("execution.external", { count: workers.filter((w) => w.status === "online" || w.status === "draining").length })
            : t("execution.none")}
        </span>
      </div>

      {ready ? (
        <div className="fw-setup__confirm-note"><Check className="icon" aria-hidden="true" /> {t("execution.ready")}</div>
      ) : (
        <div className="gs-choices">
          <Button variant="secondary" to="/admin/workers"><Server className="icon" aria-hidden="true" /> {t("execution.configureWorkers")}</Button>
          <Button variant="ghost" to="/admin/settings/server">{t("execution.enableInternal")}</Button>
        </div>
      )}

      <StepFooter onContinue={onContinue} onSkip={onSkip} continueLabel={ready ? t("continue") : t("execution.skipAnyway")} />
    </div>
  );
}

/** Step 4 — informational production recommendations (links, no forms). */
function RecommendationsStep({ onContinue, onSkip }: { onContinue: () => void; onSkip: () => void }): JSX.Element {
  const { t } = useTranslation("onboarding");
  const config = useConfigQuery().data;
  const secretKeyDone = config?.security.secretKeyConfigured === true;

  const recs: { Icon: typeof KeyRound; to: string; title: string; desc: string; done?: boolean }[] = [
    { Icon: KeyRound, to: "/admin/settings/server", title: t("recommendations.secretKey"), desc: t("recommendations.secretKeyDesc"), done: secretKeyDone },
    { Icon: ShieldCheck, to: "/profile", title: t("recommendations.mfa"), desc: t("recommendations.mfaDesc") },
    { Icon: HardDrive, to: "/admin/settings/retention", title: t("recommendations.retention"), desc: t("recommendations.retentionDesc") },
    { Icon: Users, to: "/admin/users", title: t("recommendations.invite"), desc: t("recommendations.inviteDesc") },
  ];

  return (
    <div>
      <h1 className="fw-setup__title">{t("recommendations.title")}</h1>
      <div className="fw-setup__rule" />
      <p className="fw-setup__sub">{t("recommendations.desc")}</p>

      <ul className="gs-recs">
        {recs.map(({ Icon, to, title, desc, done }) => (
          <li key={title}>
            <Button variant="ghost" to={to} className="gs-rec">
              <Icon className="icon" aria-hidden="true" />
              <span className="gs-rec__text">
                <span className="gs-rec__title">{title}{done ? <span className="gs-rec__done"><Check className="icon" aria-hidden="true" /> {t("recommendations.done")}</span> : null}</span>
                <span className="gs-rec__desc">{desc}</span>
              </span>
              <ArrowRight className="icon gs-rec__go" aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>

      <StepFooter onContinue={onContinue} onSkip={onSkip} continueLabel={t("continue")} />
    </div>
  );
}

/** Step 5 — finalize: create the first project (repo flow if a provider is set,
 * else the manual Git URL form) or just enter the workspace. */
function FinishStep({ workspaceHome, onLeave }: { workspaceHome: string; onLeave: (to: string) => void }): JSX.Element {
  const { t } = useTranslation("onboarding");
  const providers = useSourceControlProvidersQuery(true).data;
  const hasProvider = (providers?.length ?? 0) > 0;
  const createTarget = hasProvider ? `${workspaceHome}/integrations` : `${workspaceHome}/projects/new`;

  return (
    <div>
      <h1 className="fw-setup__title">{t("finish.title")}</h1>
      <div className="fw-setup__rule" />
      <p className="fw-setup__sub">{t("finish.desc")}</p>

      <div className="gs-actions gs-actions--stack">
        <Button variant="primary" onClick={() => onLeave(createTarget)}>
          {t("finish.createProject")} <ArrowRight className="icon" aria-hidden="true" />
        </Button>
        <Button variant="secondary" onClick={() => onLeave(workspaceHome)}>{t("finish.goToWorkspace")}</Button>
      </div>
    </div>
  );
}
