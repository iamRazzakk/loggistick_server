import { UnrecoverableError } from "bullmq";
import { USER_ROLES } from "../../../enums/user";
import { FirebaseHelperFMC } from "../../../helpers/firebaseHelperFMC";
import { emitToUsers } from "../../../helpers/notificationsHelper";
import {
  SEND_BROADCAST_JOB,
  notificationQueue,
} from "../../../queue/notification.queue";
import QueryBuilder from "../../builder/queryBuilder";
import { User } from "../user";
import { Notification } from "../notification";
import { BroadcastAudience } from "./broadcast.interface";
import { BroadcastNotification } from "./broadcast.model";

type SendBroadcastPayload = {
  title: string;
  description: string;
  audience: BroadcastAudience | BroadcastAudience[];
  sentBy: string;
};

const normalizeAudience = (
  audience: BroadcastAudience | BroadcastAudience[],
): BroadcastAudience[] => {
  const values = [...new Set(Array.isArray(audience) ? audience : [audience])];
  if (values.includes("ALL")) return ["ALL"];
  return values;
};

/** In-app rows are written in batches of this size (one round trip each). */
const INSERT_BATCH = 1000;

/**
 * "ALL" means the app users: riders and drivers. Dispatchers only get a
 * broadcast when "DISPATCHER" is chosen explicitly, so rider/driver news
 * never lands in the dispatch dashboard by accident.
 */
export const audienceRoles = (audience: BroadcastAudience[]) =>
  audience.includes("ALL") ? [USER_ROLES.USER, USER_ROLES.DRIVER] : audience;

/**
 * Everyone who gets this broadcast, with their push token, in ONE query.
 * (Was two scans of the same users: one for tokens, one for ids.)
 */
const collectRecipients = async (audience: BroadcastAudience[]) => {
  const users = await User.find({
    role: { $in: audienceRoles(audience) },
    isBanned: false,
    isPushNotificationEnabled: true,
  })
    .select("_id role fcmToken")
    .lean<{ _id: unknown; role?: string; fcmToken?: string | null }[]>();
  const tokens = [
    ...new Set(
      users
        .map((user) => user.fcmToken)
        .filter((token): token is string => Boolean(token)),
    ),
  ];
  return { users, tokens };
};

const removeInvalidTokens = async (tokens: string[]) => {
  if (!tokens.length) return;

  await User.updateMany(
    { fcmToken: { $in: tokens } },
    { $set: { fcmToken: null } },
  );
};

const sendBroadcast = async (payload: SendBroadcastPayload) => {
  const title = payload.title.trim();
  const description = payload.description.trim();
  const audience = normalizeAudience(payload.audience);

  const notification = await BroadcastNotification.create({
    title,
    description,
    audience,
    sentBy: payload.sentBy,
    successCount: 0,
    failureCount: 0,
    status: "queued",
  });

  try {
    await notificationQueue.add(
      SEND_BROADCAST_JOB,
      { notificationId: String(notification._id) },
      { jobId: String(notification._id) },
    );
  } catch (error) {
    await BroadcastNotification.findByIdAndDelete(notification._id);
    throw error;
  }

  return notification;
};

const processBroadcast = async (notificationId: string) => {
  const notification = await BroadcastNotification.findById(notificationId);
  if (!notification) {
    throw new UnrecoverableError("Broadcast notification was not found.");
  }

  if (notification.status === "sent") return;

  const referenceId = notification._id.toString();
  const { users, tokens } = await collectRecipients(notification.audience);

  // A retried job (worker crash mid-way) must not notify people twice.
  // Push is sent before any in-app row is written, so existing rows also mean
  // the push already went out.
  const alreadyNotified = new Set(
    (
      await Notification.distinct("receiver", {
        referenceId,
        screen: "push_notification",
      })
    ).map(String),
  );

  if (alreadyNotified.size === 0) {
    const delivery = await FirebaseHelperFMC.sendNotificationToUsers({
      tokens,
      title: notification.title,
      body: notification.description,
      data: {
        audience: notification.audience.join(","),
      },
    });
    await removeInvalidTokens(delivery.invalidTokens);
    notification.successCount = delivery.successCount;
    notification.failureCount = delivery.failureCount;
  }

  // In-app notifications: batched insertMany (was one awaited create + emit
  // per user, i.e. N sequential round trips). Same document and socket event
  // as sendNotifications, so the apps see no difference.
  const pending = users.filter((user) => !alreadyNotified.has(String(user._id)));
  for (let i = 0; i < pending.length; i += INSERT_BATCH) {
    const docs = pending.slice(i, i + INSERT_BATCH).map((user) => ({
      text: notification.title,
      description: notification.description,
      receiver: user._id,
      sender: notification.sentBy,
      read: false,
      referenceId,
      screen: "push_notification" as const,
      type: "admin" as const,
      recipientRole: user.role,
      event: "broadcast" as const,
      entityType: "broadcast" as const,
      entityId: referenceId,
    }));
    const inserted = await Notification.insertMany(docs, { ordered: false });
    for (const doc of inserted) {
      const receiver = String(doc.receiver);
      emitToUsers(receiver, `get-notification::${receiver}`, doc);
    }
  }

  notification.status = "sent";
  await notification.save();
};

const markBroadcastFailed = async (notificationId: string) => {
  await BroadcastNotification.updateOne(
    { _id: notificationId, status: { $ne: "sent" } },
    { $set: { status: "failed" } },
  );
};

const getBroadcasts = async (query: Record<string, unknown>) => {
  const data = new QueryBuilder(BroadcastNotification.find(), query)
    .sort()
    .paginate()
    .fields()
    .populate(["sentBy"], { sentBy: "firstName lastName email role" });

  const [result, meta] = await Promise.all([
    data.modelQuery.exec(),
    data.getPaginationInfo(),
  ]);

  return { result, meta };
};

export const BroadcastNotificationService = {
  sendBroadcast,
  processBroadcast,
  markBroadcastFailed,
  getBroadcasts,
};
