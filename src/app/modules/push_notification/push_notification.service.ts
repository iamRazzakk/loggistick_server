import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { IPushNotification } from "./push_notification.interface";
import { PushNotification } from "./push_notification.model";
import QueryBuilder from "../../builder/queryBuilder";
import { User } from "../user";
import { FirebaseHelperFMC } from "../../../helpers/firebaseHelperFMC";
import { sendNotifications } from "../../../helpers/notificationsHelper";
import { JwtPayload } from "jsonwebtoken";

const createPushNotificationIntoDB = async (
  payload: IPushNotification,
  user: JwtPayload,
) => {
  // Known fields only (validated by the route's zod schema).
  const data = await PushNotification.create({
    title: payload.title,
    message: payload.message,
    role: payload.role,
  });
  if (!data) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Failed to create push notification",
    );
  }

  // Removed: a User.findById + a User.find over every user of the role whose
  // result was thrown away (sending is disabled below). That was an O(users)
  // scan on every request. Real broadcasts go through broadcast_notification.
  // if (tokens.length) {
  //   await FirebaseHelperFMC.sendNotificationToUsers({
  //     tokens,
  //     title: payload.title,
  //     body: payload.message,
  //   });
  // }

  return data;
};

const getAllPushNotificationsFromDB = async (
  query: Record<string, unknown>,
) => {
  const data = new QueryBuilder(PushNotification.find(), query)
    .sort()
    .paginate()
    .fields();
  const [result, meta] = await Promise.all([
    data.modelQuery.exec(),
    data.getPaginationInfo(),
  ]);
  return {
    result,
    meta,
  };
};

export const PushNotificationServices = {
  createPushNotificationIntoDB,
  getAllPushNotificationsFromDB,
};
