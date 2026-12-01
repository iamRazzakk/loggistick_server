import { User } from "./user.model";

/** Placeholder older app builds sent when Firebase gave no token. Never a real device. */
const FAKE_TOKENS = new Set(["test_fcm_token"]);

/** A usable device token, or null for missing / placeholder values. */
export const cleanFcmToken = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const token = value.trim();
  if (!token || FAKE_TOKENS.has(token)) return null;
  return token;
};

/**
 * Save the device's push token on this user. A device belongs to one user at
 * a time, so the same token is removed from anyone else (e.g. after switching
 * accounts on one phone). Does nothing for a missing / placeholder token.
 */
export const assignFcmToken = async (userId: unknown, value: unknown) => {
  const token = cleanFcmToken(value);
  if (!token || !userId) return false;
  await User.updateMany(
    { _id: { $ne: userId }, fcmToken: token },
    { $set: { fcmToken: null } },
  );
  await User.updateOne({ _id: userId }, { $set: { fcmToken: token } });
  return true;
};

/** Logout: stop pushes to this device. Only clears it if it is still this user's token. */
export const clearFcmToken = async (userId: unknown, value?: unknown) => {
  if (!userId) return;
  const token = cleanFcmToken(value);
  await User.updateOne(
    token ? { _id: userId, fcmToken: token } : { _id: userId },
    { $set: { fcmToken: null } },
  );
};
