// Phase 3 MFA building blocks: RFC 6238 codes, replay refusal, secret
// encryption at rest and recovery codes.

jest.mock("../../src/config", () => ({
  __esModule: true,
  default: {
    jwt: { secret: "test-jwt-secret" },
    mfa: { issuer: "LOGISS RIDES", encryptionKey: undefined, required: false },
  },
}));

import {
  base32Decode,
  base32Encode,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  otpauthUrl,
  totpAt,
  verifyTotp,
} from "../../src/helpers/totp";

// RFC 6238 appendix B, SHA-1 seed "12345678901234567890".
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));

describe("TOTP codes", () => {
  it("base32 round-trips", () => {
    expect(RFC_SECRET).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(base32Decode(RFC_SECRET).toString()).toBe("12345678901234567890");
    expect(base32Decode("gezd gnbv-gy3t qojq").toString()).toBe("1234567890");
  });

  it("matches the RFC 6238 test vectors (last 6 digits)", () => {
    expect(totpAt(RFC_SECRET, Math.floor(59 / 30))).toBe("287082");
    expect(totpAt(RFC_SECRET, Math.floor(1111111109 / 30))).toBe("081804");
    expect(totpAt(RFC_SECRET, Math.floor(1234567890 / 30))).toBe("005924");
    expect(totpAt(RFC_SECRET, Math.floor(2000000000 / 30))).toBe("279037");
  });

  it("accepts the current code and one step of clock drift, nothing older", () => {
    const now = 1_700_000_000_000;
    const step = Math.floor(now / 30000);
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step), { now })).toBe(step);
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step - 1), { now })).toBe(step - 1);
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step + 1), { now })).toBe(step + 1);
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step - 3), { now })).toBeNull();
    expect(verifyTotp(RFC_SECRET, "12345", { now })).toBeNull();
    expect(verifyTotp(RFC_SECRET, "abcdef", { now })).toBeNull();
  });

  it("refuses a code that was already used (replay)", () => {
    const now = 1_700_000_000_000;
    const step = Math.floor(now / 30000);
    const code = totpAt(RFC_SECRET, step);
    expect(verifyTotp(RFC_SECRET, code, { now, lastUsedStep: step })).toBeNull();
    expect(verifyTotp(RFC_SECRET, totpAt(RFC_SECRET, step + 1), { now, lastUsedStep: step })).toBe(step + 1);
  });

  it("new secrets are 160-bit base32", () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(secret)).toHaveLength(20);
    expect(generateTotpSecret()).not.toBe(secret);
  });

  it("builds an otpauth link the apps understand", () => {
    const url = otpauthUrl("ABC", "ops@example.com");
    expect(url).toMatch(/^otpauth:\/\/totp\/LOGISS%20RIDES%3Aops%40example\.com\?/);
    expect(url).toContain("secret=ABC");
    expect(url).toContain("issuer=LOGISS+RIDES");
  });
});

describe("secret encryption", () => {
  it("round-trips and never stores the plain secret", () => {
    const secret = generateTotpSecret();
    const stored = encryptSecret(secret);
    expect(stored).toMatch(/^v1\./);
    expect(stored).not.toContain(secret);
    expect(encryptSecret(secret)).not.toBe(stored); // random IV
    expect(decryptSecret(stored)).toBe(secret);
  });

  it("refuses a tampered value", () => {
    const stored = encryptSecret("SECRET");
    const parts = stored.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => decryptSecret(parts.join("."))).toThrow();
    expect(() => decryptSecret("plain")).toThrow();
  });
});

describe("recovery codes", () => {
  it("are 10 one-off codes, compared by hash, typing-tolerant", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
    const [first] = codes;
    expect(hashRecoveryCode(first.toUpperCase().replace("-", " "))).toBe(hashRecoveryCode(first));
    expect(hashRecoveryCode(first)).toMatch(/^[0-9a-f]{64}$/);
  });
});
