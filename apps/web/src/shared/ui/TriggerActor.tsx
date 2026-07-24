import { GitCommit, User } from "lucide-react";
import { fmtTrigger } from "../lib/util";

// kinds that mean "a source-control event", not a person
const PROVIDER_KINDS = new Set(["github", "gitlab", "provider"]);

/** Renders a run's trigger as an icon (person vs source-control) + the actor name. */
export function TriggerActor({ triggeredBy, className }: { triggeredBy: string; className?: string }) {
  const kind = triggeredBy.includes(":") ? triggeredBy.slice(0, triggeredBy.indexOf(":")) : "";
  const Icon = PROVIDER_KINDS.has(kind) ? GitCommit : User;
  return (
    <span className={className}>
      <Icon className="icon-inline" aria-hidden="true" /> {fmtTrigger(triggeredBy)}
    </span>
  );
}
