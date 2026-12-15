import { User } from "./user.model";

/** Placeholder older app builds sent when Firebase gave no token. Never a real device. */
const FAKE_TOKENS = new Set(["test_fcm_token"]);

/** Devices kept per user (phone + tablet + a reinstall or two); oldest dropped. */
export const MAX_DEVICES_PER_USER = 5;

/** A usable device token, or null for missing / placeholder values. */
export const cleanFcmToken = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const token = value.trim();
  if (!token || FAKE_TOKENS.has(token)) return null;
  return token;
};

/**
 * Save the device's push token on this user. A user may have several devices
 * (QA-08): the token joins `fcmTokens` (newest last, at most 5), and
 * `fcmToken` stays the newest one for older code. A device belongs to one
 * user at a time, so the token is removed from anyone else (e.g. after
 * switching accounts on one phone). Does nothing for a missing / placeholder token.
 */
export const assignFcmToken = async (userId: unknown, value: unknown) => {
  const token = cleanFcmToken(value);
  if (!token || !userId) return false;
  await User.updateMany(
    { _id: { $ne: userId }, fcmToken: token },
    { $set: { fcmToken: null } },
  );
  await User.updateMany(
    { _id: { $ne: userId }, fcmTokens: token },
    { $pull: { fcmTokens: token } },
  );
  // Move it to the end (newest): pull, then push with a cap.
  await User.updateOne({ _id: userId }, { $pull: { fcmTokens: token } });
  await User.updateOne(
    { _id: userId },
    {
      $set: { fcmToken: token },
      $push: { fcmTokens: { $each: [token], $slice: -MAX_DEVICES_PER_USER } },
    },
  );
  return true;
};

/**
 * Logout: stop pushes to this device. With a token only that device is
 * removed (other devices keep getting pushes); without one, all of them.
 */
export const clearFcmToken = async (userId: unknown, value?: unknown) => {
  if (!userId) return;
  const token = cleanFcmToken(value);
  if (!token) {
    await User.updateOne({ _id: userId }, { $set: { fcmToken: null, fcmTokens: [] } });
    return;
  }
  await User.updateOne({ _id: userId }, { $pull: { fcmTokens: token } });
  await User.updateOne({ _id: userId, fcmToken: token }, { $set: { fcmToken: null } });
};

type TokenHolder = { fcmToken?: string | null; fcmTokens?: string[] | null };

/** Every device token of these users (unique). */
export const deviceTokensOf = (users: TokenHolder[]) => [
  ...new Set(
    users.flatMap((user) =>
      [user.fcmToken, ...(user.fcmTokens ?? [])].filter(
        (token): token is string => Boolean(cleanFcmToken(token)),
      ),
    ),
  ),
];

/** Tokens FCM says no longer exist: removed from every user. */
export const removeInvalidFcmTokens = async (tokens: string[]) => {
  if (!tokens.length) return;
  await User.updateMany({ fcmToken: { $in: tokens } }, { $set: { fcmToken: null } });
  await User.updateMany({ fcmTokens: { $in: tokens } }, { $pull: { fcmTokens: { $in: tokens } } });
};
