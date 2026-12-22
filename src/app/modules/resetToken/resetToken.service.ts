import crypto from "crypto";
import { Types } from "mongoose";
import { ResetToken } from "./resetToken.model";

/**
 * Issues a single-use password token for a user and returns the raw value
 * for the link or app. Only its SHA-256 is stored (same hash that
 * POST /auth/reset-password checks), and older tokens for the user are removed.
 */
export const issueResetToken = async (
  userId: unknown,
  ttlMs: number,
): Promise<string> => {
  const raw = crypto.randomBytes(32).toString("hex");
  const hash = crypto.createHash("sha256").update(raw).digest("hex");
  const user = userId as Types.ObjectId;
  await ResetToken.deleteMany({ user });
  await ResetToken.create({
    user,
    token: hash,
    expireAt: new Date(Date.now() + ttlMs),
  });
  return raw;
};
