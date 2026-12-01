import { IUser } from "./user.interface";
import { JwtPayload } from "jsonwebtoken";
import { User } from "./user.model";
import { Types } from "mongoose";
import { County } from "../serviceAndTariff/counties/counties.model";
import { Booking } from "../booking/booking.model";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import generateOTP from "../../../util/generateOTP";
import { emailTemplate } from "../../../shared/emailTemplate";
import { randomUUID } from "crypto";
import { emailQueue } from "../../../queue/email.queue";
import { redisService } from "../../../redis/redis.service";
import { USER_ROLES } from "../../../enums/user";
import {
  getDispatcherAllowedSet,
  setDispatcherRoutes,
} from "../../../helpers/dispatcherRouteCache";
import { findInvalidDispatcherRoutes } from "../../../util/permissionRouteList";
import QueryBuilder from "../../builder/queryBuilder";
import {
  AuthorizationClaim,
  FundingAuthorizationServices,
} from "../funding_sources/funding_authorization.service";
import { isRiderFullyCovered } from "../funding_sources/fundingCoverage";

// Public signup: only riders and drivers can self-register.
const SIGNUP_ROLES: string[] = [USER_ROLES.USER, USER_ROLES.DRIVER];

// Fields a person may set on public signup. Everything else
// (verified, isAdminVerifiedDriver, isBanned, accessScope, applicationStatus,
// trip, stripe ids, …) is ignored and falls back to the schema defaults.
const SIGNUP_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
  "contact",
  "email",
  "password",
  "role",
  "location",
  "county",
  "authorizationID",
] as const;

const DRIVER_DATA_FIELDS = [
  "driverExperience",
  "licenseNumber",
  "licenseClass",
  "expirationDate",
  "licenseImage",
] as const;

// Fields a logged-in user may change on their own profile.
const PROFILE_UPDATE_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
  "contact",
  "location",
  "profile",
  "isPushNotificationEnabled",
] as const;

// Fields an admin/dispatcher may set when creating a driver.
const ADMIN_DRIVER_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
  "contact",
  "email",
  "password",
  "location",
  "county",
] as const;

const pickFields = <T extends Record<string, any>>(
  source: T | undefined,
  fields: readonly string[],
) => {
  const result: Record<string, unknown> = {};
  if (!source || typeof source !== "object") return result;
  for (const field of fields) {
    if (source[field] !== undefined) result[field] = source[field];
  }
  return result;
};

const createUserToDB = async (payload: Partial<IUser>): Promise<IUser> => {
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

  // Riders: verify the authorization ID against the county's funding source
  // and reserve it for this new account before the user is saved.
  const userId = new Types.ObjectId();
  let claim: AuthorizationClaim | null = null;
  if (payload.role === USER_ROLES.USER) {
    claim = await FundingAuthorizationServices.claimAuthorization({
      countyId: safePayload.county,
      code: safePayload.authorizationID,
      userId,
    });
    if (claim.code) safePayload.authorizationID = claim.code;
    else delete safePayload.authorizationID;
    if (claim.authorizationId) {
      safePayload.fundingAuthorizationId = claim.authorizationId;
    }
  } else {
    delete safePayload.authorizationID;
  }

  let createUser;
  try {
    createUser = await User.create({ ...safePayload, _id: userId });
  } catch (error) {
    await FundingAuthorizationServices.releaseAuthorization(
      claim?.authorizationId ?? null,
      userId,
    );
    throw error;
  }
  if (!createUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to create user");
  }

  //send email
  const otp = generateOTP();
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

const getUserProfileFromDB = async (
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

const updateProfileToDB = async (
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
  let claim: AuthorizationClaim | null = null;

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
      claim = await FundingAuthorizationServices.claimAuthorization({
        countyId: safePayload.county ?? isExistUser.county,
        code: authId,
        userId: new Types.ObjectId(String(id)),
      });
      safePayload.authorizationID = claim.code;
      if (claim.authorizationId) {
        safePayload.fundingAuthorizationId = claim.authorizationId;
      }
    }
  }

  try {
    const updateDoc = await User.findOneAndUpdate({ _id: id }, safePayload, {
      new: true,
      runValidators: true,
    });
    return updateDoc;
  } catch (error) {
    await FundingAuthorizationServices.releaseAuthorization(
      claim?.authorizationId ?? null,
      new Types.ObjectId(String(id)),
    );
    throw error;
  }
};

// driver list
const PUBLIC_DRIVER_FIELDS =
  "firstName middleName lastName profile trip isOnDuty location";

/** Never sent in a user list (internal or payment ids). */
const HIDDEN_LIST_FIELDS =
  "-tokenVersion -socialId -stripeCustomerId -stripeDefaultPaymentMethodId";

/** Page size for user lists: default 10, never more than this per request. */
const USER_LIST_MAX_LIMIT = 200;

const listPaging = (query: Record<string, any>) => {
  const toInt = (value: unknown, fallback: number) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= 1 ? n : fallback;
  };
  return {
    page: toInt(query.page, 1),
    limit: Math.min(toInt(query.limit, 10), USER_LIST_MAX_LIMIT),
  };
};

const FINISHED_TRIP_STATUSES = ["completed", "trip-completed"];

/**
 * The `trip` field on User is never updated, so lists showed 0 trips.
 * Count finished trips from bookings instead (by rider or by driver).
 */
const withTripCounts = async <T extends { _id: unknown }>(
  users: T[],
  by: "userId" | "driverId",
) => {
  if (!users.length) return users;
  const counts = await Booking.aggregate<{ _id: Types.ObjectId; count: number }>([
    {
      $match: {
        [by]: { $in: users.map((u) => u._id) },
        bookingStatus: { $in: FINISHED_TRIP_STATUSES },
      },
    },
    { $group: { _id: `$${by}`, count: { $sum: 1 } } },
  ]);
  const byId = new Map(counts.map((c) => [String(c._id), c.count]));
  return users.map((u) => ({ ...u, trip: byId.get(String(u._id)) ?? 0 }));
};

const getAllDriversFromDB = async (
  query: Record<string, any>,
  actor?: JwtPayload,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  const { searchTerm, ...restQuery } = query;
  const term = String(searchTerm ?? "").trim();
  const base = {
    role: USER_ROLES.DRIVER,
    isAdminVerifiedDriver: true,
  };
  const filter: Record<string, unknown> = { ...base };

  if (term) {
    const words = term
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .split(/\s+/)
      .filter(Boolean);

    filter.$and = words.map((word) => ({
      $or: ["firstName", "lastName", "middleName", "email", "contact"].map(
        (field) => ({
          [field]: { $regex: word, $options: "i" },
        }),
      ),
    }));
  }

  const isRider = actor?.role === USER_ROLES.USER;
  // Riders only see public driver info; admins/dispatchers see everything.
  const baseQuery = User.find(filter).select(
    isRider ? PUBLIC_DRIVER_FIELDS : HIDDEN_LIST_FIELDS,
  );

  // Riders may only search and page. Staff may also filter by fields.
  const qb = new QueryBuilder(baseQuery, {
    ...(isRider ? {} : restQuery),
    ...listPaging(query),
  }).filter();
  // Query-string filters must not replace the base conditions
  // (e.g. ?role=SUPER_ADMIN used to list admins here).
  qb.modelQuery = qb.modelQuery.where(base).sort("-createdAt _id");
  qb.paginate();

  const [docs, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  const plain = docs.map((d) => d.toJSON() as IUser & { _id: Types.ObjectId });
  const data = await withTripCounts(plain, "driverId");
  return { data, meta };
};

// rider list
const getAllRidersFromDB = async (
  query: Record<string, any>,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  const base = { role: USER_ROLES.USER };
  const qb = new QueryBuilder(User.find(base).select(HIDDEN_LIST_FIELDS), {
    ...query,
    ...listPaging(query),
  })
    .filter()
    .sort()
    .search(["firstName", "lastName", "middleName", "email", "contact"]);
  // Query-string filters must not replace the role (?role=SUPER_ADMIN).
  qb.modelQuery = qb.modelQuery.where(base).populate({
    path: "county",
    select: "name programName",
  });
  qb.paginate();

  const [docs, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  const plain = docs.map((d) => d.toJSON() as IUser & { _id: Types.ObjectId });
  const data = await withTripCounts(plain, "userId");
  return { data, meta };
};

// driver application list
const getAllDriverApplicationsFromDB = async (
  query: Record<string, any>,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  const qb = new QueryBuilder(
    User.find({
      verified: true,
      role: USER_ROLES.DRIVER,
      applicationStatus: "pending",
      isAdminVerifiedDriver: false,
    }),
    query,
  )
    .filter()
    .sort()
    .search(["firstName", "lastName", "middleName", "email", "contact"])
    .paginate();
  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};

// DISPATCHER create

const normalizeAllowedRoutes = (routes: string[] | undefined): string[] => {
  if (!routes) {
    return [];
  }

  const unique = [
    ...new Set(
      routes.map((route) => {
        const trimmed = route.trim();
        return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
      }),
    ),
  ];

  const invalid = findInvalidDispatcherRoutes(unique);
  if (invalid.length) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Invalid dispatcher routes: ${invalid.join(", ")}`,
    );
  }
  return unique;
};

// dispatcher list
const getAllDispatchersFromDB = async (
  query: Record<string, any>,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  const qb = new QueryBuilder(User.find({ role: USER_ROLES.DISPATCHER }), query)
    .filter()
    .sort()
    .search(["firstName", "lastName", "middleName", "email", "contact"])
    .paginate();
  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};

// A dispatcher can only hand out routes they have themselves.
const assertScopeWithinActor = async (actor: JwtPayload, routes: string[]) => {
  if (actor?.role === USER_ROLES.SUPER_ADMIN) return;
  const actorScope = new Set(await getDispatcherAllowedSet(String(actor?.id)));
  const notAllowed = routes.filter((route) => !actorScope.has(route));
  if (notAllowed.length) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      `You can't grant routes you don't have: ${notAllowed.join(", ")}`,
    );
  }
};

const createDispatcherAsAdminIntoDB = async (
  payload: Partial<IUser>,
  actor: JwtPayload,
) => {
  if (!payload.accessScope) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Access scope is required!");
  }
  const accessScope = normalizeAllowedRoutes(payload.accessScope);
  await assertScopeWithinActor(actor, accessScope);
  const result = await User.create({
    firstName: payload.firstName,
    lastName: payload.lastName,
    middleName: payload.middleName,
    email: payload.email,
    password: payload.password,
    accessScope,
    verified: true,
    contact: payload.contact,
    dateOfBirth: new Date(),
    role: USER_ROLES.DISPATCHER,
  });
  setDispatcherRoutes(result._id.toString(), accessScope);
  // send email
  const createAccountTemplate = emailTemplate.dispatcherCreated({
    email: result.email!,
    password: payload.password!,
    firstName: result.firstName,
    lastName: result.lastName,
    middleName: result.middleName ?? "",
  });
  const emailData = {
    jobId: randomUUID(),
    to: createAccountTemplate.to,
    subject: createAccountTemplate.subject,
    html: createAccountTemplate.html,
    type: "create_account",
  };
  await emailQueue.add("send-email", emailData);

  return result;
};

const updateDispatcherRoutesIntoDB = async (
  dispatcherId: string,
  accessScope: string[],
  actor: JwtPayload,
) => {
  const routes = normalizeAllowedRoutes(accessScope);
  if (actor?.role !== USER_ROLES.SUPER_ADMIN) {
    if (String(actor?.id) === String(dispatcherId)) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "You can't change your own access scope",
      );
    }
    await assertScopeWithinActor(actor, routes);
  }
  const dispatcher = await User.findOneAndUpdate(
    { _id: dispatcherId, role: USER_ROLES.DISPATCHER },
    { accessScope: routes },
    { new: true },
  ).select("firstName lastName email role accessScope");

  if (!dispatcher) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Dispatcher doesn't exist!");
  }

  setDispatcherRoutes(dispatcherId, routes);
  return dispatcher;
};

const MIN_PASSWORD_LENGTH = 8;

const createDriverAsAdminIntoDB = async (payload: IUser) => {
  if (!payload.password || String(payload.password).length < MIN_PASSWORD_LENGTH) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
    );
  }
  // role is always DRIVER here — never taken from the body.
  const result = await User.create({
    ...pickFields(payload, ADMIN_DRIVER_FIELDS),
    driverData: pickFields(payload.driverData, DRIVER_DATA_FIELDS),
    role: USER_ROLES.DRIVER,
    verified: true,
    isAdminVerifiedDriver: true,
    applicationStatus: "approved",
  });
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to create driver");
  }
  // send email
  const createAccountTemplate = emailTemplate.driverCreated({
    email: result.email!,
    password: payload.password!,
    firstName: result.firstName,
    lastName: result.lastName,
    middleName: result.middleName ?? "",
  });
  const emailData = {
    jobId: randomUUID(),
    to: createAccountTemplate.to,
    subject: createAccountTemplate.subject,
    html: createAccountTemplate.html,
    type: "create_account",
  };
  await emailQueue.add("send-email", emailData);
  return result;
};

const bannedUserAndDriverFromDB = async (id: string) => {
  const isExistUser = await User.findById(id).lean().select("isBanned role");
  if (!isExistUser) {
    throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");
  }
  if (isExistUser.role === USER_ROLES.SUPER_ADMIN) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      " Super admin can't be banned!",
    );
  }
  const user = await User.findByIdAndUpdate(
    id,
    { isBanned: !isExistUser.isBanned },
    { new: true },
  );
  if (!user) {
    throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");
  }
  return user;
};

type DriverApplicationUpdate = Partial<
  Pick<
    IUser,
    | "firstName"
    | "middleName"
    | "lastName"
    | "dateOfBirth"
    | "contact"
    | "location"
  >
> & {
  driverData?: Partial<NonNullable<IUser["driverData"]>>;
  deletedLicenseImages?: string[];
  newLicenseImages?: string[];
};

// update the authenticated driver's pending application
const updateDriverApplicationIntoDB = async (
  user: JwtPayload,
  payload: DriverApplicationUpdate,
) => {
  const driver = await User.findOne({
    _id: user.id,
    role: USER_ROLES.DRIVER,
  });

  if (!driver) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Driver application not found!");
  }

  const deletedImages = Array.isArray(payload.deletedLicenseImages)
    ? new Set(
        payload.deletedLicenseImages.filter(
          (image) => typeof image === "string",
        ),
      )
    : new Set<string>();
  const existingImages = (driver.driverData?.licenseImage ?? []).filter(
    (image) => !deletedImages.has(image),
  );
  const newImages = Array.isArray(payload.newLicenseImages)
    ? payload.newLicenseImages.filter((image) => typeof image === "string")
    : [];
  const licenseImage = [...new Set([...existingImages, ...newImages])];

  if (licenseImage.length > 10) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "A maximum of 10 license images is allowed",
    );
  }

  const {
    deletedLicenseImages: _deletedLicenseImages,
    newLicenseImages: _newLicenseImages,
    driverData,
    ...personalData
  } = payload;
  const currentDriverData = driver.toObject().driverData;

  const result = await User.findByIdAndUpdate(
    driver._id,
    {
      $set: {
        ...personalData,
        driverData: {
          ...currentDriverData,
          ...driverData,
          licenseImage,
        },
      },
    },
    { new: true, runValidators: true },
  );

  if (!result) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Failed to update driver application",
    );
  }
  return result;
};

export const UserService = {
  createUserToDB,
  getUserProfileFromDB,
  updateProfileToDB,
  getAllDriversFromDB,
  getAllRidersFromDB,
  getAllDriverApplicationsFromDB,
  createDispatcherAsAdminIntoDB,
  updateDispatcherRoutesIntoDB,
  getAllDispatchersFromDB,
  createDriverAsAdminIntoDB,
  bannedUserAndDriverFromDB,
  updateDriverApplicationIntoDB,
};
