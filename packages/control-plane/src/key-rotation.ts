/**
 * Encryption root-key rotation. Re-encrypts every built-in stored
 * credential from an old root key to a new one. Blobs that will not decrypt
 * under the old key are reported and skipped — they never fail the rotation of
 * unrelated entries. Provider-backed credentials (no stored value) are untouched.
 *
 * The root key itself is never stored in the database (it lives in
 * `FW_SECRET_KEY` / the `secret.key` file), so both keys never coexist at rest.
 * After a successful rotation the operator swaps the active key and restarts.
 *
 * **Recovery:** back up the data dir before rotating. A blob in the `failed`
 * list could not be decrypted with the old key (a prior rotation, a wrong key,
 * or corruption) and is left untouched — restore it from backup or rewrite its
 * value before retiring the old key.
 */
import type { RunStore } from "@flowwright/runtime";
import { decryptSecret, encryptSecret } from "./secrets.js";

export interface KeyRotationFailure {
  kind: "credential";
  /** Credential id. */
  id: string;
  name: string;
}

export interface KeyRotationReport {
  credentials: { rotated: number; failed: KeyRotationFailure[] };
  /** Active MFA TOTP secrets re-encrypted. */
  mfa: { rotated: number };
  /** Outbound-proxy password re-encrypted. `failed` when a stored
   * password could not be decrypted under the old key (left untouched). */
  proxy: { rotated: number; failed: boolean };
  /** SMTP password re-encrypted. `failed` when a stored password could not be
   * decrypted under the old key (left untouched). */
  smtp: { rotated: number; failed: boolean };
}

export async function reencryptAll(store: RunStore, oldKey: Buffer, newKey: Buffer): Promise<KeyRotationReport> {
  const report: KeyRotationReport = {
    credentials: { rotated: 0, failed: [] },
    mfa: { rotated: 0 },
    proxy: { rotated: 0, failed: false },
    smtp: { rotated: 0, failed: false },
  };

  // MFA seeds are authentication secrets: a rotation that can't recover one must
  // fail atomically, not skip-and-report like a credential. Decrypt-verify
  // every MFA secret under the old key BEFORE any write, so a bad key leaves nothing
  // half-rotated.
  const mfaSecrets = await store.listActiveMfaSecrets();
  const mfaReencrypted = mfaSecrets.map((m) => {
    try {
      return { id: m.id, next: encryptSecret(newKey, decryptSecret(oldKey, m.secretEnc)) };
    } catch {
      throw new Error(`MFA secret ${m.id} could not be decrypted with the old key — rotation aborted`);
    }
  });

  for (const cred of await store.listCredentials()) {
    if (cred.provider !== "builtin" || cred.valueEnc === null) continue; // provider-backed: nothing stored
    try {
      const plaintext = decryptSecret(oldKey, cred.valueEnc);
      await store.reencryptCredentialValue(cred.id, encryptSecret(newKey, plaintext));
      report.credentials.rotated++;
    } catch {
      report.credentials.failed.push({ kind: "credential", id: cred.id, name: cred.name });
    }
  }

  const proxy = await store.getOutboundProxy();
  if (proxy !== null && proxy.passwordEnc !== null) {
    try {
      const plaintext = decryptSecret(oldKey, proxy.passwordEnc);
      await store.putOutboundProxy({ ...proxy, passwordEnc: encryptSecret(newKey, plaintext) });
      report.proxy.rotated++;
    } catch {
      report.proxy.failed = true;
    }
  }

  const smtp = await store.getSmtpConfig();
  if (smtp !== null && smtp.passwordEnc !== null) {
    try {
      const plaintext = decryptSecret(oldKey, smtp.passwordEnc);
      await store.putSmtpConfig({ ...smtp, passwordEnc: encryptSecret(newKey, plaintext) });
      report.smtp.rotated++;
    } catch {
      report.smtp.failed = true;
    }
  }

  for (const { id, next } of mfaReencrypted) {
    await store.setMfaSecret(id, next);
    report.mfa.rotated++;
  }

  return report;
}
