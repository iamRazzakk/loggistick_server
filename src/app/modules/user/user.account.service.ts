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
import { claimForUser, notifyEligibilityApproved, verifyForSignup } from "../riderEligibility";
import { notify } from "../notify";
import { SIGNUP_FIELDS, DRIVER_DATA_FIELDS, PROFILE_UPDATE_FIELDS, pickFields } from "./user.fields";
import { getStaffAccessFromDB } from "./user.dispatcher.service";
import { holdsRole, rolesOf } from "./user.roles";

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

  // QA-01/02: a rider's Funding Source comes from the approved passenger list,
  // not from the picker alone. The ID must be on that Funding Source's list,
  // active, match the rider's last name + date of birth and not be claimed.
  let eligibility: Awaited<ReturnType<typeof verifyForSignup>> = null;
  if (payload.role === USER_ROLES.USER) {
    eligibility = await verifyForSignup({
      countyId: safePayload.county,
      authorizationId: safePayload.authorizationID,
      lastName: safePayload.lastName,
      dateOfBirth: safePayload.dateOfBirth,
    });
    if (eligibility) {
      safePayload.county = eligibility.countyId;
      safePayload.authorizationID = eligibility.authorizationId;
    }
  }

  const createUser = await User.create(safePayload);
  if (!createUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to create user");
  }
  if (eligibility && !(await claimForUser(eligibility._id, createUser._id))) {
    // Someone claimed the same ID in the same moment: undo this account.
    await User.deleteOne({ _id: createUser._id });
    throw new ApiError(
      StatusCodes.CONFLICT,
      "This Authorization ID is already linked to another account. Please contact your program office.",
    );
  }

  // QA-14 N-01 (staff dashboard; the welcome email is the code email below)
  // and N-03 when the rider matched the approved passenger list.
  if (createUser.role === USER_ROLES.USER) {
    void notify("account.rider_registered", {
      userId: createUser._id,
      countyId: createUser.county,
      entityType: "rider",
      entityId: createUser._id,
      vars: { name: [createUser.firstName, createUser.lastName].filter(Boolean).join(" ") },
    });
    if (eligibility) await notifyEligibilityApproved(eligibility._id, createUser._id, eligibility.countyId);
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
  const stored =
    typeof isExistUser.toJSON === "function" ? isExistUser.toJSON() : isExistUser;
  // QA-18: `role` is the role this session acts as (a driver signed in to the
  // dashboard is DISPATCHER here); `roles` lists every role the email holds.
  const sessionRole = holdsRole(stored, user.role) ? user.role : stored.role;
  const profile = { ...stored, role: sessionRole, roles: rolesOf(stored) };
  // Free = admin-exempt rider or a 100% free funding source.
  const fullyCovered =
    profile.role === USER_ROLES.USER
      ? await isRiderFullyCovered(id)
      : Boolean(profile.isCoPayExempt);
  // QA-17: staff get their effective permissions and pages (role or list).
  const staffAccess =
    profile.role === USER_ROLES.DISPATCHER ? await getStaffAccessFromDB(String(id)) : {};
  return {
    ...profile,
    ...staffAccess,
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
    holdsRole(isExistUser, USER_ROLES.DISPATCHER)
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

  // Filling in Funding Source / Authorization ID later runs the same approved
  // list check as sign-up (QA-01).
  let eligibility: Awaited<ReturnType<typeof verifyForSignup>> = null;
  if (
    isExistUser.role === USER_ROLES.USER &&
    (safePayload.county !== undefined || safePayload.authorizationID !== undefined)
  ) {
    eligibility = await verifyForSignup({
      countyId: safePayload.county ?? isExistUser.county,
      authorizationId: safePayload.authorizationID ?? isExistUser.authorizationID,
      lastName: safePayload.lastName ?? isExistUser.lastName,
      dateOfBirth: safePayload.dateOfBirth ?? isExistUser.dateOfBirth,
      forUserId: isExistUser._id,
    });
    if (eligibility) {
      if (!(await claimForUser(eligibility._id, isExistUser._id as Types.ObjectId)))
        throw new ApiError(
          StatusCodes.CONFLICT,
          "This Authorization ID is already linked to another account. Please contact your program office.",
        );
      safePayload.county = eligibility.countyId;
      safePayload.authorizationID = eligibility.authorizationId;
    }
  }

  const updateDoc = await User.findOneAndUpdate({ _id: id }, safePayload, {
    returnDocument: "after",
    runValidators: true,
  });
  // QA-14 N-03 (deduplicated per record + rider, so a repeat save is quiet).
  if (eligibility && updateDoc)
    await notifyEligibilityApproved(eligibility._id, isExistUser._id, eligibility.countyId);
  return updateDoc;
};
