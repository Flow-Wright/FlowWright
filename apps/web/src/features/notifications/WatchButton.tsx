/** Watch/unwatch toggle for a project or run — creates/deletes a notification
 * subscription for the current user. */
import { BellRing, Bell } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useCreateSubscriptionMutation, useDeleteSubscriptionMutation, useMySubscriptionsQuery } from "../../shared/lib/query";
import { Button } from "../../shared/ui/Button";

export function WatchButton({ resourceType, resourceId }: { resourceType: "project" | "run"; resourceId: string }): JSX.Element {
  const { t } = useTranslation("notifications");
  const subs = useMySubscriptionsQuery();
  const create = useCreateSubscriptionMutation();
  const remove = useDeleteSubscriptionMutation();
  const existing = subs.data?.find((s) => s.resourceType === resourceType && s.resourceId === resourceId);
  const busy = subs.isLoading || create.isPending || remove.isPending;

  return (
    <Button
      variant="secondary"
      disabled={busy}
      onClick={() => {
        if (existing) remove.mutate(existing.id);
        else create.mutate({ resourceType, resourceId, eventFilter: [] });
      }}
    >
      {existing
        ? <><BellRing className="icon" aria-hidden="true" /> {t("watch.watching")}</>
        : <><Bell className="icon" aria-hidden="true" /> {t("watch.watch")}</>}
    </Button>
  );
}
