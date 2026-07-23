import { useTranslation } from "react-i18next";
import { Button } from "../../shared/ui/Button";
import {
  useAccountIdentitiesQuery,
  useLinkableProvidersQuery,
  useStartAccountLinkMutation,
  useUnlinkAccountMutation,
} from "../../shared/lib/query";

/** Profile section: link/unlink source-control provider accounts. A linked account lets
 * org-member sync map the user into the workspaces their org grants. */
export function ConnectedAccounts(): JSX.Element | null {
  const { t } = useTranslation(["auth", "common"]);
  const identities = useAccountIdentitiesQuery();
  const providers = useLinkableProvidersQuery();
  const startLink = useStartAccountLinkMutation();
  const unlink = useUnlinkAccountMutation();

  // Nothing to link and nothing linked → no source-control apps support linking; hide.
  const linkable = providers.data ?? [];
  const linked = identities.data ?? [];
  if (linkable.length === 0 && linked.length === 0) return null;

  const linkedConfigIds = new Set(linked.map((i) => i.configId));

  return (
    <section className="fcard-section">
      <div className="fcard-head">{t("profile.connectedAccounts")}</div>
      <div className="fcard-body">
        <div className="profile-hint" style={{ marginTop: 0, marginBottom: 12 }}>{t("profile.connectedAccountsHelp")}</div>
        {linked.length > 0 && (
          <div className="profile-rows" style={{ marginBottom: 12 }}>
            {linked.map((i) => (
              <div className="fcard-row" key={i.configId}>
                <span className="k">{i.provider}</span>
                <span className="v" style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <span className="lime">{i.login}</span>
                  <Button variant="ghost" size="sm" loading={unlink.isPending} disabled={unlink.isPending} onClick={() => unlink.mutate(i.configId)}>{t("profile.unlink")}</Button>
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="login-actions">
          {linkable.filter((p) => !linkedConfigIds.has(p.configId)).map((p) => (
            <Button key={p.configId} variant="secondary" size="sm" loading={startLink.isPending} disabled={startLink.isPending} onClick={() => startLink.mutate(p.configId)}>
              {t("profile.connectProvider", { provider: p.displayName })}
            </Button>
          ))}
        </div>
      </div>
    </section>
  );
}
