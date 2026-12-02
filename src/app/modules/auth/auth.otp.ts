/** One-time codes (email OTP) and password-reset tokens. */
import crypto from "crypto";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { redisService } from "../../../redis/redis.service";

/** OTP lifetime in Redis, in SECONDS (redis `EX`). */
export const OTP_TTL_SECONDS = 3 * 60;
/** Wrong guesses allowed per email before the code is burned. */
export const OTP_MAX_ATTEMPTS = 5;
/** How long the attempt counter lives; resending a code does not reset it. */
export const OTP_ATTEMPT_WINDOW_SECONDS = 15 * 60;
/** Reset-token lifetime. */
export const RESET_TOKEN_TTL_MS = 5 * 60 * 1000;

const otpKey = (email: string) => `otp:${email}`;
const attemptsKey = (email: string) => `otp-attempts:${email}`;

/** 6-digit code from a CSPRNG (Math.random is predictable). */
export const newOtp = () => crypto.randomInt(100000, 1000000);

export const saveOtp = (email: string, otp: number) =>
  redisService.post({ key: otpKey(email), value: otp, expiration: OTP_TTL_SECONDS });

/**
 * Checks a code and burns it after OTP_MAX_ATTEMPTS wrong guesses, so a
 * 900,000-code space can't be brute-forced from many IPs. Throws on failure;
 * on success the code and the counter are removed (single use).
 */
export const consumeOtp = async (email: string, code: unknown) => {
  // Reserve the attempt atomically BEFORE checking: with get-then-set, a burst
  // of parallel guesses all read the same count and slip past the limit.
  const attempt = await redisService.incr(attemptsKey(email), OTP_ATTEMPT_WINDOW_SECONDS);
  if (attempt > OTP_MAX_ATTEMPTS) {
    throw new ApiError(
      StatusCodes.TOO_MANY_REQUESTS,
      "Too many wrong codes. Please wait 15 minutes and request a new code.",
    );
  }
  const stored = await redisService.get(otpKey(email));
  if (!stored || Number(stored) !== Number(code)) {
    if (attempt >= OTP_MAX_ATTEMPTS) await redisService.del(otpKey(email));
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid otp!");
  }
  await redisService.del(otpKey(email));
  await redisService.del(attemptsKey(email));
};

/** 256-bit random token for the client; only its SHA-256 is stored. */
export const newResetToken = () => {
  const raw = crypto.randomBytes(32).toString("hex");
  return { raw, hash: hashResetToken(raw) };
};

export const hashResetToken = (raw: string) =>
  crypto.createHash("sha256").update(raw).digest("hex");

/** The app sends the token as-is in Authorization; also accept "Bearer <t>". */
export const readResetToken = (header: unknown) =>
  typeof header === "string" ? header.replace(/^Bearer\s+/i, "").trim() : "";
