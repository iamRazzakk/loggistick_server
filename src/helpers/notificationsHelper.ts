import { USER_ROLES } from "../enums/user";
import { INotification, Notification } from "../app/modules/notification";
import { User } from "../app/modules/user";
import {
  pushNotificationQueue,
  SEND_PUSH_NOTIFICATION_JOB,
} from "../queue/pushNotification.queue";
import { logger } from "../shared/logger";
import { userRoom } from "./socketRooms";

// export const sendNotifications = async (data: any): Promise<INotification> => {
//   const result = await Notification.create(data);

//   //@ts-ignore
//   const socketIo = global.io;

//   if (socketIo) {
//     socketIo.emit(`get-notification::${data?.receiver}`, result);
//   }

//   return result;
// };

/**
 * Send a socket event only to the given users. Every authenticated socket
 * joins its own `user:<id>` room (see socketHelper), so nobody else gets it.
 * Never throws: a socket problem must not break the request.
 */
export const emitToUsers = (
  userIds: unknown | unknown[],
  event: string,
  payload: unknown,
) => {
  try {
    const socketIo = (global as typeof globalThis & { io?: any }).io;
    if (!socketIo) return;
    const ids = [
      ...new Set(
        (Array.isArray(userIds) ? userIds : [userIds])
          .map((id) => (id == null ? "" : String(id).trim()))
          .filter(Boolean),
      ),
    ];
    if (!ids.length) return;
    socketIo.to(ids.map(userRoom)).emit(event, payload);
  } catch (error) {
    logger.error(`Socket emit "${event}" failed: ${error}`);
  }
};

export const sendNotifications = async (data: any): Promise<INotification> => {
  const result = await Notification.create(data);

  // Was io.emit (every connected user got everyone's notifications).
  // Same event name, now only to the receiver.
  if (data?.receiver) {
    emitToUsers(data.receiver, `get-notification::${data.receiver}`, result);
  }

  return result;
};
type NotifyAdminsInput = {
  sender: string;
  text: string;
  description?: string;
  referenceId: string;
  screen?: INotification["screen"];
  type?: INotification["type"];
};

export const notifyAdmins = async ({
  sender,
  text,
  description,
  referenceId,
  screen = "booking",
  type = "user",
}: NotifyAdminsInput) => {
  const admin = await User.findOne({
    role: USER_ROLES.SUPER_ADMIN,
    isBanned: { $ne: true },
    _id: { $ne: sender },
  }).select("_id");

  if (!admin) return;

  await sendNotifications({
    receiver: admin._id,
    sender,
    text,
    description,
    referenceId,
    screen,
    type,
  });
};

/** Socket event the admin dashboard listens to (in each admin's own room). */
export const ADMIN_NOTIFICATION_EVENT = "admin:notification";

/**
 * Tell every active super admin: saved in each one's notification list (so
 * the bell count and Notifications page show it) and sent live by socket
 * (`admin:notification`) so an open dashboard shows it right away.
 * Never throws: the caller's work is already done.
 */
export const notifyAllAdmins = async ({
  sender,
  text,
  description,
  referenceId,
  screen = "booking",
  data,
}: Omit<NotifyAdminsInput, "type" | "sender"> & {
  sender?: unknown;
  /** Extra fields for the dashboard (e.g. bookingId, amount). */
  data?: Record<string, unknown>;
}) => {
  try {
    const admins = await User.find({
      role: USER_ROLES.SUPER_ADMIN,
      isBanned: { $ne: true },
    })
      .select("_id")
      .lean();
    for (const admin of admins) {
      const notification = await Notification.create({
        receiver: admin._id,
        sender: sender ?? admin._id,
        text,
        description,
        referenceId,
        screen,
        type: "admin",
      });
      emitToUsers(admin._id, ADMIN_NOTIFICATION_EVENT, {
        _id: String(notification._id),
        text,
        description,
        referenceId,
        screen,
        createdAt: (notification as { createdAt?: Date }).createdAt,
        ...data,
      });
    }
  } catch (error) {
    logger.error(`Admin notification "${text}" failed: ${error}`);
  }
};

type SendPushNotificationInput = {
  userIds: string | string[];
  title: string;
  body: string;
  data?: Record<string, string>;
};

const toStringData = (data?: Record<string, string>) => {
  if (!data) return undefined;

  return Object.fromEntries(
    Object.entries(data)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, String(value)]),
  );
};

export const sendPushNotification = async ({
  userIds,
  title,
  body,
  data,
}: SendPushNotificationInput) => {
  const ids = [
    ...new Set(
      (Array.isArray(userIds) ? userIds : [userIds])
        .map((id) => id?.toString().trim())
        .filter(Boolean),
    ),
  ];

  const trimmedTitle = title?.trim();
  const trimmedBody = body?.trim();
  if (!ids.length || !trimmedTitle || !trimmedBody) return;

  await pushNotificationQueue.add(SEND_PUSH_NOTIFICATION_JOB, {
    userIds: ids,
    title: trimmedTitle,
    body: trimmedBody,
    data: toStringData(data),
  });
};
