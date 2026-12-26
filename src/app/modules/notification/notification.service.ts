import { JwtPayload } from "jsonwebtoken";
import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { INotification } from "./notification.interface";
import { Notification } from "./notification.model";
import QueryBuilder from "../../builder/queryBuilder";

const isObjectIdString = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);

/** Only staff write notifications by hand (dashboard "send notification"). */
const STAFF_ROLES: string[] = [USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER];
const SCREENS = ["booking", "chat", "push_notification"];
const TYPES = ["admin", "user"];
const NOTIFICATION_MAX_LIMIT = 100;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

const optionalText = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : undefined;

const createNotificationIntoDB = async (
  data: INotification,
  user: JwtPayload,
) => {
  // Riders/drivers could POST any text as type "admin" to any user id
  // (phishing that looks like it came from the company). The apps never call
  // this; system notifications are created server-side via sendNotifications.
  if (!STAFF_ROLES.includes(user.role)) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "Only staff can send notifications",
    );
  }
  const input = (data ?? {}) as unknown as Record<string, unknown>;
  const text = optionalText(input.text, 500)?.trim();
  if (!text) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Notification text is required");
  }
  if (!isObjectIdString(input.receiver)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid receiver");
  }

  // Known fields only; sender always from the token, `read` never preset.
  const doc: Record<string, unknown> = {
    text,
    receiver: input.receiver,
    sender: user.id,
  };
  const description = optionalText(input.description, 2000);
  if (description !== undefined) doc.description = description;
  const referenceId = optionalText(input.referenceId, 100);
  if (referenceId !== undefined) doc.referenceId = referenceId;
  if (SCREENS.includes(input.screen as string)) doc.screen = input.screen;
  if (TYPES.includes(input.type as string)) doc.type = input.type;

  // Same key order as before for API consumers.
  const ordered = Object.fromEntries(
    ["text", "description", "receiver", "referenceId", "screen", "type", "sender"]
      .filter((key) => key in doc)
      .map((key) => [key, doc[key]]),
  );
  return Notification.create(ordered);
};

const getNotificationsFromDB = async (
  user: JwtPayload,
  query: Record<string, unknown>,
) => {
  // Own notifications only; page size capped. Sorted newest first by default
  // and served by the { receiver, createdAt } index.
  const safeQuery: Record<string, unknown> = {
    page: Math.min(toPositiveInt(query.page, 1), 10_000),
    limit: Math.min(toPositiveInt(query.limit, 10), NOTIFICATION_MAX_LIMIT),
    ...(typeof query.sort === "string" ? { sort: query.sort } : {}),
  };
  const qb = new QueryBuilder(
    Notification.find({ receiver: user.id }),
    safeQuery,
  )
    .paginate()
    .populate(["sender", "acknowledgedBy"], {
      acknowledgedBy: "firstName lastName",
      // Was the string "{firstName: 1, ...}", which is not a valid projection.
      sender: "firstName middleName lastName profile",
    })
    .sort();

  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};
// read notification
const readNotificationIntoDB = async (user: JwtPayload, id: string) => {
  if (!isObjectIdString(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid notification id");
  }
  const result = await Notification.findOneAndUpdate(
    { _id: id, receiver: user.id },
    { $set: { read: true } },
    { returnDocument: "after" },
  );
  return result;
};

// read all notifications
const readAllNotificationsIntoDB = async (user: JwtPayload) => {
  const result = await Notification.updateMany(
    { receiver: new Types.ObjectId(user.id), read: false },
    { $set: { read: true } },
  );
  return result;
};

// total unread notifications

const countUnreadNotificationsFromDB = async (user: JwtPayload) => {
  // Counted on the { receiver, read } index (was a collection scan).
  const result = await Notification.countDocuments({
    receiver: user.id,
    read: false,
  }).lean();
  return result;
};

export const NotificationService = {
  createNotificationIntoDB,
  getNotificationsFromDB,
  readNotificationIntoDB,
  readAllNotificationsIntoDB,
  countUnreadNotificationsFromDB,
};
