import { useMemo, useState } from "react";
import type { AuditEventDto } from "@flowwright/api-contract";
import { Bell, Cpu, Folder, GitBranch, KeyRound, Play, Settings, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { formatDate, formatRelativeTime, formatTime } from "../../i18n/format";
import { initials } from "../../shared/lib/identity";
import "./audit.css";

export type AuditCategory =
  | "all"
  | "runs"
  | "credentials"
  | "auth"
  | "workers"
  | "projects"
  | "sourceControl"
  | "notifications"
  | "system";

export function categoryFor(action: string): Exclude<AuditCategory, "all"> {
  const namespace = action.split(".", 1)[0] ?? "";
  if (namespace === "run") return "runs";
  if (namespace === "credential") return "credentials";
  if (["auth", "user", "profile"].includes(namespace)) return "auth";
  if (namespace === "worker") return "workers";
  if (["project", "workspace"].includes(namespace)) return "projects";
  if (["sourcecontrol", "provider", "account"].includes(namespace))
    return "sourceControl";
  if (namespace === "notification") return "notifications";
  return "system";
}

/** Actions that destroy or deny something, styled in red. Matched on the action's
 * LAST segment and anchored: a substring test made `project.unarchive` contain
 * `archive`, so restoring a project rendered as a deletion. */
export function isDestructive(action: string): boolean {
  return /(?:^|_)(?:fail|error|delete|remov|revok|archiv|skip)/.test(action.split(".").pop() ?? "");
}

export function categoryIcon(
  category: Exclude<AuditCategory, "all">
): JSX.Element {
  const props = { className: "icon", "aria-hidden": true as const };
  if (category === "runs") return <Play {...props} />;
  if (category === "credentials") return <KeyRound {...props} />;
  if (category === "auth") return <ShieldAlert {...props} />;
  if (category === "workers") return <Cpu {...props} />;
  if (category === "projects") return <Folder {...props} />;
  if (category === "sourceControl") return <GitBranch {...props} />;
  if (category === "notifications") return <Bell {...props} />;
  return <Settings {...props} />;
}

function detailsText(details: unknown): string {
  if (details === null || details === undefined || details === "") return "";
  if (typeof details === "string") return details;
  try {
    return JSON.stringify(details);
  } catch {
    return String(details);
  }
}

function DetailsPairs({ details }: { details: Record<string, unknown> }): JSX.Element {
  return (
    <>
      {Object.entries(details).map(([key, value], i) => (
        <span className="audit-kv" key={key}>
          {i > 0 && <span className="audit-kv-sep"> · </span>}
          <em>{key}</em>{" "}
          {typeof value === "object" && value !== null ? JSON.stringify(value) : String(value)}
        </span>
      ))}
    </>
  );
}

function dayKey(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function dayLabel(at: number, t: TFunction<"audit">): string {
  const date = new Date(at);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const suffix = formatDate(at, { month: "short", day: "numeric" });
  if (dayKey(at) === dayKey(today.getTime()))
    return t("dates.today", { date: suffix });
  if (dayKey(at) === dayKey(yesterday.getTime()))
    return t("dates.yesterday", { date: suffix });
  return formatDate(at, { weekday: "long", month: "short", day: "numeric" });
}

export function exportAuditCsv(
  rows: AuditEventDto[],
  filename = "flowwright-audit.csv"
): void {
  const esc = (value: string): string => `"${value.replace(/"/g, '""')}"`;
  const header = [
    "seq",
    "time",
    "actor",
    "action",
    "target",
    "workspace",
    "details",
  ];
  const body = rows.map((event) =>
    [
      String(event.seq),
      new Date(event.at).toISOString(),
      event.actor,
      event.action,
      event.target,
      event.workspaceId ?? "",
      detailsText(event.details),
    ]
      .map(esc)
      .join(",")
  );
  const csv = [header.join(","), ...body].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function AuditEventRow({ event }: { event: AuditEventDto }): JSX.Element {
  const { t } = useTranslation("audit");
  const category = categoryFor(event.action);
  const categoryLabels: Record<AuditCategory, string> = {
    all: t("categories.all"),
    runs: t("categories.runs"),
    credentials: t("categories.credentials"),
    auth: t("categories.auth"),
    workers: t("categories.workers"),
    projects: t("categories.projects"),
    sourceControl: t("categories.sourceControl"),
    notifications: t("categories.notifications"),
    system: t("categories.system"),
  };
  const details = detailsText(event.details);
  const destructive = isDestructive(event.action);
  return (
    <article className={`audit-event audit-event--${category}${destructive ? " audit-event--destructive" : ""}`}>
      <span
        className="audit-event-icon"
        aria-label={t("eventLabel", { category: categoryLabels[category] })}
      >
        {categoryIcon(category)}
      </span>
      <div className="audit-event-main">
        <div className="audit-event-title">
          <code>{event.action}</code>
          <span>{event.target || "—"}</span>
        </div>
        {details !== "" && (
          <div className="audit-event-details" title={details}>
            {typeof event.details === "object" && event.details !== null && !Array.isArray(event.details)
              ? <DetailsPairs details={event.details as Record<string, unknown>} />
              : details}
          </div>
        )}
      </div>
      <div className="audit-actor">
        <span className="audit-avatar" aria-hidden="true">
          {initials(event.actor)}
        </span>
        <span>{event.actor}</span>
      </div>
      <span className="audit-scope">{event.workspaceId ?? t("server")}</span>
      <time className="audit-time" dateTime={new Date(event.at).toISOString()}>
        <strong>{formatRelativeTime(event.at)}</strong>
        <span>{formatTime(event.at)}</span>
      </time>
      <div className="audit-mobile-meta">
        <span className="audit-avatar" aria-hidden="true">
          {initials(event.actor)}
        </span>
        <span>
          {event.actor} · {formatRelativeTime(event.at)}
        </span>
      </div>
    </article>
  );
}

export interface AuditGroup {
  key: string;
  label: string;
  events: AuditEventDto[];
}

export interface AuditFilters {
  query: string;
  setQuery: (value: string) => void;
  actor: string;
  setActor: (value: string) => void;
  actions: string[];
  setActions: (value: string[]) => void;
  category: AuditCategory;
  setCategory: (value: AuditCategory) => void;
  actorOpts: Array<{ value: string; label?: string }>;
  actionOpts: Array<{ value: string }>;
  visibleCategories: AuditCategory[];
  categoryLabels: Record<AuditCategory, string>;
  filtered: AuditEventDto[];
  groups: AuditGroup[];
}

/** Client-side search/actor/action/category filter state plus day-grouping, shared by every audit view. */
export function useAuditFilters(events: AuditEventDto[]): AuditFilters {
  const { t } = useTranslation("audit");
  const [query, setQuery] = useState("");
  const [actor, setActor] = useState("");
  const [actions, setActions] = useState<string[]>([]);
  const [category, setCategory] = useState<AuditCategory>("all");
  const categoryLabels: Record<AuditCategory, string> = {
    all: t("categories.all"),
    runs: t("categories.runs"),
    credentials: t("categories.credentials"),
    auth: t("categories.auth"),
    workers: t("categories.workers"),
    projects: t("categories.projects"),
    sourceControl: t("categories.sourceControl"),
    notifications: t("categories.notifications"),
    system: t("categories.system"),
  };

  const actorOpts = useMemo(
    () => [
      { value: "", label: t("allUsers") },
      ...[...new Set(events.map((event) => event.actor))]
        .sort()
        .map((value) => ({ value })),
    ],
    [events, t]
  );
  const actionOpts = useMemo(
    () =>
      [...new Set(events.map((event) => event.action))]
        .sort()
        .map((value) => ({ value })),
    [events]
  );
  const visibleCategories = useMemo(() => {
    const present = new Set(events.map((event) => categoryFor(event.action)));
    return (
      [
        "all",
        "runs",
        "credentials",
        "auth",
        "workers",
        "projects",
        "sourceControl",
        "notifications",
        "system",
      ] as AuditCategory[]
    ).filter((value) => value === "all" || present.has(value));
  }, [events]);

  const normalizedQuery = query.trim().toLowerCase();
  const filtered = events.filter((event) => {
    const matchesText =
      normalizedQuery === "" ||
      [
        event.actor,
        event.action,
        event.target,
        event.workspaceId ?? "",
        detailsText(event.details),
      ].some((value) => value.toLowerCase().includes(normalizedQuery));
    return (
      matchesText &&
      (actor === "" || event.actor === actor) &&
      (actions.length === 0 || actions.includes(event.action)) &&
      (category === "all" || categoryFor(event.action) === category)
    );
  });
  const groups = useMemo(() => {
    const result: AuditGroup[] = [];
    for (const event of filtered) {
      const key = dayKey(event.at);
      const previous = result[result.length - 1];
      if (previous?.key === key) previous.events.push(event);
      else result.push({ key, label: dayLabel(event.at, t), events: [event] });
    }
    return result;
  }, [filtered, t]);

  return {
    query,
    setQuery,
    actor,
    setActor,
    actions,
    setActions,
    category,
    setCategory,
    actorOpts,
    actionOpts,
    visibleCategories,
    categoryLabels,
    filtered,
    groups,
  };
}
