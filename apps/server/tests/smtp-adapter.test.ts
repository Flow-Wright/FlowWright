/**
 * Fake-SMTP e2e: the real nodemailer adapter
 * sends through a local `smtp-server` instance and the message arrives intact.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { SMTPServer } from "smtp-server";
import { randomBytes } from "node:crypto";
import { buildEmailFromRow, createSmtpAdapter } from "../src/notifications/smtp-adapter.js";
import { EmailSendError, encryptSecret } from "@flowwright/control-plane";
import type { SmtpConfigRow } from "@flowwright/runtime";

let server: SMTPServer;
let port = 0;
const received: string[] = [];

beforeAll(async () => {
  server = new SMTPServer({
    secure: false,
    authOptional: true,
    disabledCommands: ["STARTTLS"],
    onData(stream, _session, callback) {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", () => {
        received.push(Buffer.concat(chunks).toString("utf8"));
        callback();
      });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.server.address();
  port = typeof addr === "object" && addr !== null ? addr.port : 0;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(resolve));
});

const config = (over: Partial<Parameters<typeof createSmtpAdapter>[0]> = {}) =>
  ({
    host: "127.0.0.1",
    port,
    tls: "none" as const,
    username: null,
    password: null,
    from: "FlowWright <ci@example.com>",
    replyTo: null,
    timeoutMs: 5_000,
    ...over,
  }) satisfies Parameters<typeof createSmtpAdapter>[0];

const row = (over: Partial<SmtpConfigRow> = {}): SmtpConfigRow => ({
  enabled: true,
  host: "127.0.0.1",
  port,
  tls: "none",
  username: null,
  passwordEnc: null,
  fromAddress: "FlowWright <ci@example.com>",
  replyTo: null,
  externalBaseUrl: "https://fw.example.com",
  timeoutMs: 5_000,
  maxAttempts: 3,
  rateLimitsJson: null,
  source: "ui",
  revision: 1,
  updatedAt: 0,
  updatedBy: "admin",
  ...over,
});

describe("createSmtpAdapter (fake SMTP e2e)", () => {
  it("delivers a rendered message end to end", async () => {
    const adapter = createSmtpAdapter(config());
    const result = await adapter.send(
      { to: "alice@example.com", subject: "Run failed: ci", text: "Pipeline ci failed.", html: "<p>Pipeline ci failed.</p>" },
      "k1",
    );
    expect(result.providerMessageId).toBeDefined();
    expect(received.length).toBe(1);
    expect(received[0]).toContain("Subject: Run failed: ci");
    expect(received[0]).toContain("Pipeline ci failed.");
  });

  it("classifies a connection refusal as transient", async () => {
    const adapter = createSmtpAdapter(config({ port: 1, timeoutMs: 1_000 }));
    await expect(adapter.send({ to: "a@b.c", subject: "s", text: "t", html: "<p>t</p>" }, "k2")).rejects.toSatisfy(
      (e: unknown) => e instanceof EmailSendError && e.transient,
    );
  });

  it("buildEmailFromRow: off when disabled, builds + decrypts when enabled", () => {
    const key = randomBytes(32);
    expect(buildEmailFromRow(null, key)).toBeUndefined();
    expect(buildEmailFromRow(row({ enabled: false }), key)).toBeUndefined();
    const built = buildEmailFromRow(row({ username: "u", passwordEnc: encryptSecret(key, "pw") }), key);
    expect(built?.adapter).toBeDefined();
    expect(built?.externalBaseUrl).toBe("https://fw.example.com");
    expect(built?.maxAttempts).toBe(3);
    // Undecryptable password (no key) → treated as off, never throws.
    expect(buildEmailFromRow(row({ username: "u", passwordEnc: encryptSecret(key, "pw") }), undefined)).toBeUndefined();
  });
});
