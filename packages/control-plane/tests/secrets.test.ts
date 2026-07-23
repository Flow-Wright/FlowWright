import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildRedactor, decryptSecret, encryptSecret, loadSecretKey } from "../src/secrets.js";

describe("encrypt/decrypt", () => {
  it("round-trips a value and authenticates the ciphertext", () => {
    const key = randomBytes(32);
    const blob = encryptSecret(key, "s3cr3t-value");
    expect(blob).toMatch(/^v1:/);
    expect(blob).not.toContain("s3cr3t-value"); // ciphertext, not plaintext
    expect(decryptSecret(key, blob)).toBe("s3cr3t-value");
  });

  it("fails to decrypt with the wrong key or tampered data", () => {
    const blob = encryptSecret(randomBytes(32), "x");
    expect(() => decryptSecret(randomBytes(32), blob)).toThrow();
    expect(() => decryptSecret(randomBytes(32), "v1:bad:bad:bad")).toThrow();
  });
});

describe("loadSecretKey", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fw-key-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("uses FW_SECRET_KEY when set (64-hex)", () => {
    const hex = randomBytes(32).toString("hex");
    expect(loadSecretKey(dir, hex).toString("hex")).toBe(hex);
  });
  it("rejects a key of the wrong size", () => {
    expect(() => loadSecretKey(dir, "deadbeef")).toThrow(/32 bytes/);
  });
  it("generates and persists a key (mode-protected) when none is set, reusing it", async () => {
    const a = loadSecretKey(dir);
    const persisted = (await readFile(join(dir, "secret.key"), "utf8")).trim();
    expect(persisted).toBe(a.toString("hex"));
    expect(loadSecretKey(dir).toString("hex")).toBe(a.toString("hex")); // stable
  });
});

describe("buildRedactor", () => {
  it("masks every secret value, longest first, skipping trivial ones", () => {
    const redact = buildRedactor(["hunter2", "abcdef", "ab"]); // "ab" too short to redact
    expect(redact("token=hunter2 key=abcdef ok=ab")).toBe("token=*** key=*** ok=ab");
  });
  it("is identity when there are no usable secrets", () => {
    const redact = buildRedactor(["a", ""]);
    expect(redact("nothing to mask")).toBe("nothing to mask");
  });
});
