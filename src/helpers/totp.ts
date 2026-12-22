/**
 * Time-based one-time passwords (RFC 6238, the codes of Google Authenticator,
 * Microsoft Authenticator, 1Password, Authy …) for dashboard MFA.
 *
 * Written on Node's crypto instead of a package: it is ~100 lines, and every
 * new dependency is one more thing that can be hijacked (see the 2026-12-08
 * malware incident). SHA-1, 6 digits, 30 s steps: what every app supports.
 *
 * Secrets are stored encrypted (AES-256-GCM). Key: MFA_ENCRYPTION_KEY (32
 * bytes, hex or base64). Without it the key is derived from JWT_SECRET, so MFA
 * works out of the box, but rotating JWT_SECRET would then break every
 * enrolled authenticator: set MFA_ENCRYPTION_KEY in production.
 */
import crypto from "crypto";
import config from "../config";

const STEP_SECONDS = 30;
const DIGITS = 6;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export const base32Encode = (buf: Buffer): string => {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
};

export const base32Decode = (input: string): Buffer => {
  const clean = input.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const idx = BASE32.indexOf(char);
    if (idx < 0) throw new Error("Invalid base32 secret");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
};

/** New random secret (160 bits, base32), as authenticator apps expect. */
export const generateTotpSecret = (): string => base32Encode(crypto.randomBytes(20));

export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / STEP_SECONDS);

/** The code for one time step (RFC 4226 HOTP with the step as counter). */
export const totpAt = (secret: string, step: number): string => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    (hmac[offset + 1] << 16) |
    (hmac[offset + 2] << 8) |
    hmac[offset + 3];
  return String(binary % 10 ** DIGITS).padStart(DIGITS, "0");
};

const safeEqual = (a: string, b: string) =>
  a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * The time step the code belongs to, or null. One step either side is
 * accepted (phone clock drift). A step at or before `lastUsedStep` is refused,
 * so a code can't be used twice (replay).
 */
export const verifyTotp = (
  secret: string,
  code: unknown,
  opts: { lastUsedStep?: number | null; now?: number; window?: number } = {},
): number | null => {
  const clean = String(code ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(clean)) return null;
  const now = currentStep(opts.now);
  const window = opts.window ?? 1;
  for (let delta = -window; delta <= window; delta += 1) {
    const step = now + delta;
    if (opts.lastUsedStep != null && step <= opts.lastUsedStep) continue;
    if (safeEqual(totpAt(secret, step), clean)) return step;
  }
  return null;
};

/** otpauth:// link (shown as a QR code) for an authenticator app. */
export const otpauthUrl = (secret: string, account: string, issuer = config.mfa.issuer) => {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
};

// ---------------------------------------------------------------------------
// Secret encryption at rest
// ---------------------------------------------------------------------------

let cachedKey: Buffer | null = null;
const encryptionKey = (): Buffer => {
  if (cachedKey) return cachedKey;
  const raw = config.mfa.encryptionKey?.trim();
  if (raw) {
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
    if (key.length !== 32) throw new Error("MFA_ENCRYPTION_KEY must be 32 bytes (hex or base64)");
    cachedKey = key;
  } else {
    cachedKey = Buffer.from(
      crypto.hkdfSync("sha256", Buffer.from(String(config.jwt.secret ?? "")), "logiss-mfa", "totp-secret", 32),
    );
  }
  return cachedKey;
};

/** "v1.<iv>.<tag>.<ciphertext>" (base64url parts). */
export const encryptSecret = (plain: string): string => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), data].map((p) => (typeof p === "string" ? p : p.toString("base64url"))).join(".");
};

export const decryptSecret = (stored: string): string => {
  const [version, iv, tag, data] = String(stored).split(".");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Unknown MFA secret format");
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
};

// ---------------------------------------------------------------------------
// Recovery codes (one-time, stored as SHA-256)
// ---------------------------------------------------------------------------

const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** "xxxxx-xxxxx" codes; only their hashes are stored. */
export const generateRecoveryCodes = (count = 10): string[] =>
  Array.from({ length: count }, () => {
    const bytes = crypto.randomBytes(10);
    const chars = [...bytes].map((b) => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]).join("");
    return `${chars.slice(0, 5)}-${chars.slice(5)}`;
  });

export const normalizeRecoveryCode = (code: unknown) =>
  String(code ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");

export const hashRecoveryCode = (code: unknown) =>
  crypto.createHash("sha256").update(normalizeRecoveryCode(code)).digest("hex");
