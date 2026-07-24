/**
 * Inbound Git provider webhooks → pipeline runs. The server exposes
 * `POST /api/webhooks/:provider` (github | gitlab); on a verified **push**, it
 * finds the project(s) whose `repo` matches the pushed repository (and branch,
 * if pinned) and triggers a run for each.
 *
 * Verification:
 *   - GitHub: HMAC-SHA256 of the raw body, compared to `X-Hub-Signature-256`.
 *   - GitLab: shared secret compared to `X-Gitlab-Token`.
 *
 * Repo matching normalizes URLs so `https://…/me/app.git`, `git@…:me/app.git`,
 * and a bare path all compare equal.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

export type WebhookProvider = "github" | "gitlab";

export interface WebhookEvent {
  /** Provider's event name (e.g. `"push"`, `"Push Hook"`). */
  event: string;
  /** Whether this is a push event (the kind we act on). */
  isPush: boolean;
  /** Repository URL from the payload, or null if absent. */
  repo: string | null;
  /** Branch (from `refs/heads/<branch>`), or null. */
  branch: string | null;
}

export function isWebhookProvider(v: string): v is WebhookProvider {
  return v === "github" || v === "gitlab";
}

/** Constant-time signature/token check. Returns false on any mismatch. */
export function verifyWebhook(
  provider: WebhookProvider,
  headers: IncomingHttpHeaders,
  rawBody: string,
  secret: string,
): boolean {
  if (provider === "gitlab") {
    return safeEqual(headerStr(headers["x-gitlab-token"]), secret);
  }
  const sig = headerStr(headers["x-hub-signature-256"]);
  if (sig === "") return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  return safeEqual(sig, expected);
}

/** Parse a (already-verified) webhook body into a normalized event. */
export function parseWebhook(provider: WebhookProvider, headers: IncomingHttpHeaders, rawBody: string): WebhookEvent | null {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (provider === "github") {
    const event = headerStr(headers["x-github-event"]);
    const repository = payload.repository as { clone_url?: string; ssh_url?: string; html_url?: string } | undefined;
    return {
      event,
      isPush: event === "push",
      repo: repository?.clone_url ?? repository?.ssh_url ?? repository?.html_url ?? null,
      branch: refToBranch(payload.ref),
    };
  }

  // gitlab
  const event = headerStr(headers["x-gitlab-event"]);
  const project = payload.project as { git_http_url?: string; git_ssh_url?: string } | undefined;
  const repository = payload.repository as { git_http_url?: string; url?: string } | undefined;
  return {
    event,
    isPush: event === "Push Hook",
    repo: project?.git_http_url ?? repository?.git_http_url ?? project?.git_ssh_url ?? repository?.url ?? null,
    branch: refToBranch(payload.ref),
  };
}

/**
 * Normalize a git URL to `host/owner/repo` (lowercased, no scheme, no `.git`),
 * so https/ssh/bare forms of the same repo compare equal.
 */
export function normalizeRepo(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^git@([^:]+):/, "$1/") // git@host:path → host/path
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "") // strip scheme://
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

function refToBranch(ref: unknown): string | null {
  if (typeof ref !== "string") return null;
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

function headerStr(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v[0] ?? "";
  return v ?? "";
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
