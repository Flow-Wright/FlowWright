/**
 * Workspace webhook channel: render a notification event into a
 * generic JSON / Slack / Teams incoming-webhook payload and POST it via the
 * injected (proxy-aware) fetch. Rides the same notification_deliveries state
 * machine as email — this module only renders and sends.
 */
import type { NotificationChannelRow, NotificationEventRow } from "@flowwright/runtime";
import { renderEventLine } from "./email-templates.js";
import { EmailSendError } from "./notifications-email.js";
import { decryptSecret } from "./secrets.js";

export interface WebhookSenderDeps {
  fetch: typeof globalThis.fetch;
  secretKey: Buffer;
  timeoutMs?: number;
}

/** Build the outbound payload for a channel format. Ids + display facts only. */
export function renderWebhookPayload(format: NotificationChannelRow["format"], event: NotificationEventRow, opts: { externalBaseUrl: string }): unknown {
  const { title, line } = renderEventLine(event.eventType, event.payload);
  const base = opts.externalBaseUrl.replace(/\/+$/, "");
  const runLink = event.sourceType === "run" && base !== "" ? `${base}/runs/${event.sourceId}` : null;
  if (format === "slack" || format === "teams") {
    // Both Slack and Teams incoming webhooks accept a plain `text` message.
    return { text: `${title} — ${line}${runLink !== null ? `\n${runLink}` : ""}` };
  }
  return {
    id: event.id,
    eventType: event.eventType,
    category: event.category,
    severity: event.severity,
    title,
    body: line,
    occurredAt: event.occurredAt,
    workspaceId: event.workspaceId,
    projectId: event.projectId,
    links: { ...(runLink !== null ? { run: runLink } : {}), ...(base !== "" ? { inbox: `${base}/notifications` } : {}) },
  };
}

/** POST the payload to the channel's (decrypted) URL. Throws classified errors. */
export async function sendWebhook(deps: WebhookSenderDeps, channel: NotificationChannelRow, payload: unknown): Promise<void> {
  let url: string;
  try {
    url = decryptSecret(deps.secretKey, channel.urlEnc);
  } catch {
    throw new EmailSendError("channel URL cannot be decrypted (secret key changed?)", "url_decrypt", false);
  }
  let res: Response;
  try {
    res = await deps.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 10_000),
    });
  } catch (e) {
    const code = e instanceof Error && e.name === "TimeoutError" ? "timeout" : "network";
    throw new EmailSendError(e instanceof Error ? e.message : String(e), code, true);
  }
  if (!res.ok) {
    const transient = res.status >= 500 || res.status === 429;
    throw new EmailSendError(`webhook responded ${res.status}`, `http_${res.status}`, transient);
  }
}
