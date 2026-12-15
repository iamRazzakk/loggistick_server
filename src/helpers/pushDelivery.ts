/**
 * Sends one queued push job (src/worker/pushNotification.worker.ts).
 */
import { FirebaseHelperFMC } from "./firebaseHelperFMC";
import {
  pushNotificationQueue,
  PushNotificationJobData,
  SEND_PUSH_NOTIFICATION_JOB,
} from "../queue/pushNotification.queue";
import {
  deviceTokensOf,
  removeInvalidFcmTokens,
  User,
} from "../app/modules/user";
import { logger } from "../shared/logger";

/** Re-sends of a temporary FCM failure (only the devices that failed). */
export const PUSH_RETRY_LIMIT = 3;
const PUSH_RETRY_DELAY_MS = 30_000;

/**
 * One push to every device of the users (QA-08: several devices per user).
 * FCM answers per device, so a temporary failure is re-sent only to the
 * devices that failed: the others never get it twice.
 */
export const processPushJob = async (jobId: string | undefined, data: PushNotificationJobData) => {
  const { userIds, title, body, retry = 0 } = data;
  let tokens = data.tokens;
  if (!tokens) {
    const users = await User.find({
      _id: { $in: userIds },
      isBanned: false,
      // Users who turned push off in settings get none (missing = on).
      isPushNotificationEnabled: { $ne: false },
    })
      .select("fcmToken +fcmTokens")
      .lean<{ fcmToken?: string | null; fcmTokens?: string[] }[]>();
    tokens = deviceTokensOf(users);
  }
  if (!tokens.length) return { sent: 0 };

  const delivery = await FirebaseHelperFMC.sendNotificationToUsers({
    tokens,
    title,
    body,
    data: data.data,
  });
  await removeInvalidFcmTokens(delivery.invalidTokens);
  // Delivery log (one line per push job).
  logger.info(
    `push ${jobId ?? "?"}: ${data.data?.event ?? data.data?.screen ?? "push"} ` +
      `ref=${data.data?.referenceId ?? "-"} devices=${tokens.length} ok=${delivery.successCount} ` +
      `failed=${delivery.failureCount} invalid=${delivery.invalidTokens.length} ` +
      `retry=${delivery.retryableTokens.length} attempt=${retry}`,
  );
  if (delivery.retryableTokens.length && retry < PUSH_RETRY_LIMIT) {
    await pushNotificationQueue.add(
      SEND_PUSH_NOTIFICATION_JOB,
      { ...data, tokens: delivery.retryableTokens, retry: retry + 1 },
      { delay: PUSH_RETRY_DELAY_MS * (retry + 1) },
    );
  }
  return { sent: delivery.successCount };
};
