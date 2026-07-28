/**
 * Trusted email templates. English-only; subject/text/html
 * are rendered from the notification's template key + typed render data — never
 * from user-supplied markup. Every interpolated value is escaped, and links are
 * built only from the configured external base URL.
 */
import type { NotificationRow } from "@flowwright/runtime";

export interface RenderedEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export function escapeHtml(v: unknown): string {
  return String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** English subject/body lines per template key (`notifications.<event>.title`). */
const TEMPLATES: Record<string, { subject: (d: Data) => string; line: (d: Data) => string }> = {
  "run.failed": { subject: (d) => `Run failed: ${d.pipeline}`, line: (d) => `Pipeline ${d.pipeline} failed (run ${d.runId}).` },
  "run.succeeded": { subject: (d) => `Run succeeded: ${d.pipeline}`, line: (d) => `Pipeline ${d.pipeline} succeeded (run ${d.runId}).` },
  "run.recovered": { subject: (d) => `Run recovered: ${d.pipeline}`, line: (d) => `Pipeline ${d.pipeline} recovered (run ${d.runId}).` },
  "security.password_changed": { subject: () => "Your password was changed", line: (d) => `The password for account ${d.userName} was changed. If this wasn't you, contact your administrator immediately.` },
  "security.email_changed": { subject: () => "Your email address was changed", line: (d) => `The email address for account ${d.userName} was changed. If this wasn't you, contact your administrator immediately.` },
  "security.token_created": { subject: () => "An API token was generated", line: (d) => `A new API token was generated for account ${d.userName}. If this wasn't you, contact your administrator immediately.` },
  "workspace.member.added": { subject: () => "You were added to a workspace", line: (d) => `${d.userName} was added to a workspace as ${d.role}.` },
  "workspace.member.role_changed": { subject: () => "A workspace role changed", line: (d) => `${d.userName}'s workspace role changed to ${d.role}.` },
  "worker.heartbeat_lost": { subject: (d) => `Worker heartbeat lost: ${d.host}`, line: (d) => `Worker ${d.host} stopped sending heartbeats and may be offline.` },
};

type Data = Record<string, string>;

function templateData(renderData: Record<string, unknown>): Data {
  const out: Data = {};
  for (const [k, v] of Object.entries(renderData)) out[k] = v == null ? "" : String(v);
  return out;
}

/** Only same-origin relative paths may become links — never payload-supplied URLs. */
function safeLink(base: string, path: string | null): string | null {
  if (path === null || path.includes("://") || !base) return null;
  return `${base.replace(/\/+$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
}

export interface RenderOptions {
  externalBaseUrl: string;
}

/** Render a notification into a full email (with the "why you got this" footer). */
export function renderNotificationEmail(n: NotificationRow, to: string, opts: RenderOptions): RenderedEmail {
  const type = n.titleKey.replace(/^notifications\./, "").replace(/\.title$/, "");
  const data = templateData(n.renderData);
  const t = TEMPLATES[type] ?? { subject: () => "FlowWright notification", line: () => `Notification: ${type}` };
  const security = type.startsWith("security.");

  const link = safeLink(opts.externalBaseUrl, n.actionType === "run" && n.actionTarget !== null ? `/runs/${n.actionTarget}` : "/notifications");
  const prefsLink = safeLink(opts.externalBaseUrl, "/profile");
  const reason = security
    ? "You received this mandatory security notice about your account."
    : "You received this because of your notification preferences or watches.";

  const textLines = [t.line(data), ...(link !== null ? ["", `Details: ${link}`] : []), "", "—", reason, ...(!security && prefsLink !== null ? [`Manage preferences: ${prefsLink}`] : [])];
  const htmlData: Data = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, escapeHtml(v)]));
  const htmlLines = [
    `<p>${t.line(htmlData)}</p>`,
    ...(link !== null ? [`<p><a href="${escapeHtml(link)}">View details</a></p>`] : []),
    `<hr /><p style="color:#666;font-size:12px">${escapeHtml(reason)}${!security && prefsLink !== null ? ` <a href="${escapeHtml(prefsLink)}">Manage preferences</a>` : ""}</p>`,
  ];

  return { to, subject: t.subject(data), text: textLines.join("\n"), html: htmlLines.join("\n") };
}

/** The address-verification code email (sent directly, outside the delivery queue). */
export function renderVerificationEmail(to: string, code: string): RenderedEmail {
  return {
    to,
    subject: "Verify your FlowWright notification email",
    text: `Your FlowWright email verification code is: ${code}\n\nIt expires in 15 minutes. If you didn't request this, you can ignore this message.`,
    html: `<p>Your FlowWright email verification code is:</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px">${escapeHtml(code)}</p><p>It expires in 15 minutes. If you didn't request this, you can ignore this message.</p>`,
  };
}

/** The admin "test the channel" email. */
export function renderTestEmail(to: string): RenderedEmail {
  return {
    to,
    subject: "FlowWright test email",
    text: "This is a test email from your FlowWright server. Email delivery is configured correctly.",
    html: "<p>This is a test email from your FlowWright server. Email delivery is configured correctly.</p>",
  };
}

/** Plain-text subject + one-line body for an event type (webhook payloads reuse
 * the email template lines). */
export function renderEventLine(eventType: string, renderData: Record<string, unknown>): { title: string; line: string } {
  const t = TEMPLATES[eventType] ?? { subject: () => `FlowWright: ${eventType}`, line: () => `Notification: ${eventType}` };
  const data = templateData(renderData);
  return { title: t.subject(data), line: t.line(data) };
}

/** One digest email summarizing a window's notifications. */
export function renderDigestEmail(notifications: NotificationRow[], to: string, opts: RenderOptions): RenderedEmail {
  const count = notifications.length;
  const subject = `FlowWright digest: ${count} notification${count === 1 ? "" : "s"}`;
  const prefsLink = safeLink(opts.externalBaseUrl, "/profile");
  const inboxLink = safeLink(opts.externalBaseUrl, "/notifications");

  const lines = notifications.map((n) => {
    const type = n.titleKey.replace(/^notifications\./, "").replace(/\.title$/, "");
    const t = TEMPLATES[type] ?? { subject: () => type, line: () => type };
    return t.line(templateData(n.renderData));
  });

  const text = [
    `Your FlowWright digest (${count} notification${count === 1 ? "" : "s"}):`,
    "",
    ...lines.map((l) => `- ${l}`),
    ...(inboxLink !== null ? ["", `Open your inbox: ${inboxLink}`] : []),
    "",
    "—",
    "You received this digest because of your notification preferences.",
    ...(prefsLink !== null ? [`Manage preferences: ${prefsLink}`] : []),
  ].join("\n");

  const html = [
    `<p>Your FlowWright digest (${count} notification${count === 1 ? "" : "s"}):</p>`,
    `<ul>${notifications
      .map((n) => {
        const type = n.titleKey.replace(/^notifications\./, "").replace(/\.title$/, "");
        const t = TEMPLATES[type] ?? { subject: () => type, line: () => type };
        const escaped: Data = Object.fromEntries(Object.entries(templateData(n.renderData)).map(([k, v]) => [k, escapeHtml(v)]));
        const link = safeLink(opts.externalBaseUrl, n.actionType === "run" && n.actionTarget !== null ? `/runs/${n.actionTarget}` : null);
        return `<li>${t.line(escaped)}${link !== null ? ` <a href="${escapeHtml(link)}">view</a>` : ""}</li>`;
      })
      .join("")}</ul>`,
    ...(inboxLink !== null ? [`<p><a href="${escapeHtml(inboxLink)}">Open your inbox</a></p>`] : []),
    `<hr /><p style="color:#666;font-size:12px">You received this digest because of your notification preferences.${prefsLink !== null ? ` <a href="${escapeHtml(prefsLink)}">Manage preferences</a>` : ""}</p>`,
  ].join("\n");

  return { to, subject, text, html };
}
