/**
 * SMTP transport for the email delivery worker. The only place
 * that touches nodemailer — control-plane sees just the `EmailDeliveryAdapter`
 * interface. SMTP config is DB-backed (admin-editable) and applied live via
 * {@link buildEmailFromRow}; the stored password is decrypted here with the
 * instance secret key.
 *
 * SMTP does not ride the outbound HTTP(S) proxy; deploy a local mail
 * relay when the network requires proxied egress.
 */
import nodemailer from "nodemailer";
import {
  EmailSendError,
  decryptSecret,
  type EmailApplyConfig,
  type EmailDeliveryAdapter,
} from "@flowwright/control-plane";
import type { SmtpConfigRow } from "@flowwright/runtime";

/** SMTP 4xx and connection-level failures are worth retrying; 5xx are not. */
function classify(e: unknown): { code: string; transient: boolean } {
  const err = e as { responseCode?: number; code?: string };
  if (typeof err.responseCode === "number") {
    return { code: `smtp_${err.responseCode}`, transient: err.responseCode < 500 };
  }
  const code = err.code ?? "unknown";
  const transientCodes = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EDNS", "ESOCKET", "ETLS", "ECONNECTION"]);
  return { code: String(code).toLowerCase(), transient: transientCodes.has(String(code)) || code === "unknown" };
}

/** Resolved SMTP transport params (password already decrypted). */
export interface SmtpTransportConfig {
  host: string;
  port: number;
  tls: "starttls" | "tls" | "none";
  username: string | null;
  password: string | null;
  from: string;
  replyTo: string | null;
  timeoutMs: number;
}

export function createSmtpAdapter(cfg: SmtpTransportConfig): EmailDeliveryAdapter {
  const transport = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.tls === "tls",
    ignoreTLS: cfg.tls === "none",
    requireTLS: cfg.tls === "starttls",
    connectionTimeout: cfg.timeoutMs,
    socketTimeout: cfg.timeoutMs,
    ...(cfg.username !== null ? { auth: { user: cfg.username, pass: cfg.password ?? "" } } : {}),
  });
  return {
    async send(mail, _idempotencyKey) {
      try {
        const info = await transport.sendMail({
          from: cfg.from,
          ...(cfg.replyTo !== null ? { replyTo: cfg.replyTo } : {}),
          to: mail.to,
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
        });
        return info.messageId !== undefined ? { providerMessageId: info.messageId } : {};
      } catch (e) {
        const { code, transient } = classify(e);
        throw new EmailSendError(e instanceof Error ? e.message : String(e), code, transient);
      }
    },
  };
}

/**
 * Turn a stored SMTP row into a live email transport + delivery options, or
 * `undefined` when email is off (disabled row, missing essentials, or an
 * undecryptable password). Passed to `createNestHost` as `buildEmailAdapter` so
 * admin edits hot-apply without a restart, and reused at boot for the initial
 * transport.
 */
export function buildEmailFromRow(row: SmtpConfigRow | null, secretKey: Buffer | undefined): EmailApplyConfig | undefined {
  if (row === null || !row.enabled || row.host === null || row.fromAddress === null || row.externalBaseUrl === null) {
    return undefined;
  }
  let password: string | null = null;
  if (row.passwordEnc !== null) {
    if (secretKey === undefined) return undefined; // can't decrypt without a key → treat as off
    try {
      password = decryptSecret(secretKey, row.passwordEnc);
    } catch {
      return undefined;
    }
  }
  const adapter = createSmtpAdapter({
    host: row.host,
    port: row.port,
    tls: row.tls,
    username: row.username,
    password,
    from: row.fromAddress,
    replyTo: row.replyTo,
    timeoutMs: row.timeoutMs,
  });
  return { adapter, externalBaseUrl: row.externalBaseUrl, maxAttempts: row.maxAttempts };
}
