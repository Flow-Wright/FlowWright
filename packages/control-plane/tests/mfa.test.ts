import { describe, it, expect } from "vitest";
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotp,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  totpUri,
  verifyTotp,
} from "../src/mfa.js";

// RFC 6238 Appendix B reference secret ("12345678901234567890" ASCII) in Base32.
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890", "ascii"));

describe("base32", () => {
  it("round-trips arbitrary bytes", () => {
    const buf = Buffer.from([0x00, 0xff, 0x10, 0x7a, 0x9c, 0x42, 0x01]);
    expect(base32Decode(base32Encode(buf))).toEqual(buf);
  });
  it("decodes the RFC secret back to ASCII", () => {
    expect(base32Decode(RFC_SECRET).toString("ascii")).toBe("12345678901234567890");
  });
});

describe("generateTotp — RFC 6238 SHA-1 vectors (8-digit)", () => {
  // seconds → expected 8-digit code, from RFC 6238 Appendix B (SHA-1 rows).
  const vectors: [number, string][] = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  for (const [sec, code] of vectors) {
    it(`t=${sec}`, () => {
      expect(generateTotp(RFC_SECRET, { now: sec * 1000, digits: 8 })).toBe(code);
    });
  }
});

describe("verifyTotp", () => {
  const now = 1111111111 * 1000;
  it("accepts the current 6-digit code and returns its counter", () => {
    const code = generateTotp(RFC_SECRET, { now });
    const counter = verifyTotp(RFC_SECRET, code, { now });
    expect(counter).toBe(Math.floor(now / 1000 / 30));
  });
  it("accepts the adjacent steps (±1)", () => {
    const step = 30 * 1000;
    for (const drift of [-step, step]) {
      const code = generateTotp(RFC_SECRET, { now: now + drift });
      expect(verifyTotp(RFC_SECRET, code, { now })).not.toBeNull();
    }
  });
  it("rejects two steps away", () => {
    const code = generateTotp(RFC_SECRET, { now: now + 2 * 30 * 1000 });
    expect(verifyTotp(RFC_SECRET, code, { now })).toBeNull();
  });
  it("rejects reuse of the same or an older counter (replay)", () => {
    const code = generateTotp(RFC_SECRET, { now });
    const counter = verifyTotp(RFC_SECRET, code, { now })!;
    expect(verifyTotp(RFC_SECRET, code, { now, lastCounter: counter })).toBeNull();
    expect(verifyTotp(RFC_SECRET, code, { now, lastCounter: counter + 1 })).toBeNull();
  });
  it("rejects malformed input", () => {
    expect(verifyTotp(RFC_SECRET, "12345", { now })).toBeNull();
    expect(verifyTotp(RFC_SECRET, "abcdef", { now })).toBeNull();
    expect(verifyTotp(RFC_SECRET, "", { now })).toBeNull();
  });
  it("accepts codes with whitespace", () => {
    const code = generateTotp(RFC_SECRET, { now });
    expect(verifyTotp(RFC_SECRET, `${code.slice(0, 3)} ${code.slice(3)}`, { now })).not.toBeNull();
  });
});

describe("generateTotpSecret + totpUri", () => {
  it("makes a 160-bit (32-char Base32) secret", () => {
    const s = generateTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(s).length).toBe(20);
  });
  it("builds an otpauth URI carrying the secret and issuer", () => {
    const uri = totpUri({ secret: "ABC234", account: "alice@example.com", issuer: "FlowWright" });
    const u = new URL(uri);
    expect(u.protocol).toBe("otpauth:");
    expect(u.searchParams.get("secret")).toBe("ABC234");
    expect(u.searchParams.get("issuer")).toBe("FlowWright");
    expect(decodeURIComponent(u.pathname).endsWith("FlowWright:alice@example.com")).toBe(true);
  });
});

describe("recovery codes", () => {
  it("generates ten unique 128-bit codes whose display normalizes to the hashed form", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes.map((c) => c.hash)).size).toBe(10);
    for (const { display, hash } of codes) {
      expect(display).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{1,4})+$/);
      expect(hashRecoveryCode(normalizeRecoveryCode(display))).toBe(hash);
    }
  });
});
