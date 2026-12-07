/** Own account: public signup, profile read and profile update. */
import { IUser } from "./user.interface";
import { JwtPayload } from "jsonwebtoken";
import { User } from "./user.model";
import { Types } from "mongoose";
import { County } from "../serviceAndTariff";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { emailTemplate } from "../../../shared/emailTemplate";
import { randomInt, randomUUID } from "crypto";
import { emailQueue } from "../../../queue/email.queue";
import { redisService } from "../../../redis/redis.service";
import { USER_ROLES } from "../../../enums/user";
import { isRiderFullyCovered } from "../funding_sources";
import { SIGNUP_FIELDS, DRIVER_DATA_FIELDS, PROFILE_UPDATE_FIELDS, pickFields } from "./user.fields";

// Public signup: only riders and drivers can self-register.
const SIGNUP_ROLES: string[] = [USER_ROLES.USER, USER_ROLES.DRIVER];

export const createUserToDB = async (payload: Partial<IUser>): Promise<IUser> => {
  if (!payload.role || !SIGNUP_ROLES.includes(payload.role)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Role must be USER or DRIVER",
    );
  }

  const safePayload: Record<string, unknown> = pickFields(
    payload,
    SIGNUP_FIELDS,
  );
  if (payload.role === USER_ROLES.DRIVER && payload.driverData) {
    safePayload.driverData = pickFields(payload.driverData, DRIVER_DATA_FIELDS);
  }

  // Riders keep the authorization ID they typed; drivers have none.
  if (payload.role === USER_ROLES.USER) {
    const authId = String(safePayload.authorizationID ?? "").trim();
    if (authId) safePayload.authorizationID = authId;
    else delete safePayload.authorizationID;
  } else {
    delete safePayload.authorizationID;
  }

  const createUser = await User.create(safePayload);
  if (!createUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to create user");
  }

  //send email (6-digit code from a CSPRNG; Math.random is predictable)
  const otp = randomInt(100000, 1000000);
  const values = {
    name: `${createUser.firstName} ${createUser.middleName ? createUser.middleName : ""} ${createUser.lastName}`,
    otp: otp,
    email: createUser.email!,
  };

  const emailJobId = randomUUID();
  const createAccountTemplate = emailTemplate.createAccount(values);
  const emailData = {
    jobId: emailJobId,
    to: createAccountTemplate.to,
    subject: createAccountTemplate.subject,
    html: createAccountTemplate.html,
    type: "create_account",
  };

  //save to redis
  await emailQueue.add("send-email", emailData);
  // store otp to redis
  await redisService.post({
    key: `otp:${createUser.email}`,
    value: Number(otp),
    expiration: 3 * 60, // 3 minutes
  });

  return createUser;
};

export const getUserProfileFromDB = async (
  user: JwtPayload,
): Promise<Partial<IUser>> => {
  const { id } = user;
  const isExistUser: any = await User.isExistUserById(id);
  if (!isExistUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }
  // Riders: the app shows the one-time "add your card" screen while this is false.
  const profile =
    typeof isExistUser.toJSON === "function" ? isExistUser.toJSON() : isExistUser;
  // Free = admin-exempt rider or a 100% free funding source.
  const fullyCovered =
    profile.role === USER_ROLES.USER
      ? await isRiderFullyCovered(id)
      : Boolean(profile.isCoPayExempt);
  return {
    ...profile,
    isFullyCovered: fullyCovered,
    hasSavedCard:
      Boolean(profile.stripeDefaultPaymentMethodId) || fullyCovered,
    cardRequired: !fullyCovered,
  } as Partial<IUser>;
};

export const updateProfileToDB = async (
  user: JwtPayload,
  payload: Partial<IUser>,
): Promise<Partial<IUser | null>> => {
  const { id } = user;
  const isExistUser = await User.isExistUserById(id);
  if (!isExistUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }

  // Only profile fields. role, email, password, verified, isBanned,
  // isAdminVerifiedDriver, accessScope, driverData, stripe ids… are ignored.
  // Dispatchers can't change their middleName (it is their role label in system logs).
  const allowedFields =
    isExistUser.role === USER_ROLES.DISPATCHER
      ? PROFILE_UPDATE_FIELDS.filter((field) => field !== "middleName")
      : PROFILE_UPDATE_FIELDS;
  const safePayload: Record<string, unknown> = pickFields(payload, allowedFields);

  // The app's "Complete your profile" popup asks a rider for these when they
  // are missing (e.g. a rider created from the admin dashboard without them).
  // A rider may fill them in once; changing them later stays with staff.
  if (isExistUser.role === USER_ROLES.USER) {
    const county = (payload as { county?: unknown }).county;
    if (!isExistUser.county && county != null && county !== "") {
      const countyId = String(county);
      if (!Types.ObjectId.isValid(countyId)) {
        throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid county");
      }
      const exists = await County.exists({ _id: countyId });
      if (!exists) {
        throw new ApiError(StatusCodes.BAD_REQUEST, "County not found");
      }
      safePayload.county = new Types.ObjectId(countyId);
    }
    const authId = String(payload.authorizationID ?? "").trim();
    if (!isExistUser.authorizationID?.trim() && authId) {
      safePayload.authorizationID = authId;
    }
  }

  const updateDoc = await User.findOneAndUpdate({ _id: id }, safePayload, {
    new: true,
    runValidators: true,
  });
  return updateDoc;
};
