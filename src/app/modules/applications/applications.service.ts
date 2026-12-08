import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { User } from "../user";
import QueryBuilder from "../../builder/queryBuilder";
import { USER_ROLES } from "../../../enums/user";
import { VehicleAssign } from "../vehicleassign";
import { emailTemplate } from "../../../shared/emailTemplate";
import { emailHelper } from "../../../helpers/emailHelper";
import { errorLogger } from "../../../shared/logger";

/**
 * Never sent to the dashboard. Dispatchers can read this list, and these are
 * credentials / third-party ids (push token, Stripe, social login, JWT version).
 */
const DRIVER_HIDDEN_FIELDS = [
  "password",
  "tokenVersion",
  "fcmToken",
  "stripeCustomerId",
  "stripeDefaultPaymentMethodId",
  "socialId",
  "accessScope",
]
  .map((field) => `-${field}`)
  .join(" ");

const APPLICATION_DECISIONS = ["approved", "rejected"] as const;
type ApplicationDecision = (typeof APPLICATION_DECISIONS)[number];

const updateDriverApplicationsStatusToDB = async (
  id: string,
  payload: { applicationStatus?: unknown },
) => {
  // Explicit 24-hex check (Types.ObjectId.isValid semantics vary by bson version).
  if (typeof id !== "string" || !/^[0-9a-f]{24}$/i.test(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid driver id");
  }
  const status = payload?.applicationStatus;
  if (!APPLICATION_DECISIONS.includes(status as ApplicationDecision)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'applicationStatus must be "approved" or "rejected"',
    );
  }

  // Only drivers; the verified flag always follows the decision, so a driver
  // can never be "approved but unverified" or "rejected but verified".
  const driver = await User.findOneAndUpdate(
    { _id: id, role: USER_ROLES.DRIVER },
    {
      $set: {
        applicationStatus: status,
        isAdminVerifiedDriver: status === "approved",
      },
    },
    { new: true, runValidators: true, projection: DRIVER_HIDDEN_FIELDS },
  ).lean();
  if (!driver) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Driver not found");
  }

  // Tell the driver the decision. It is already saved, so a mail-queue
  // failure is logged and never turns it into an error response.
  const name =
    `${driver.firstName ?? ""} ${driver.middleName ? driver.middleName + " " : ""}${driver.lastName ?? ""}`.trim() ||
    "there";
  const decisionEmail =
    status === "approved"
      ? emailTemplate.driverApproved({ email: driver.email, name })
      : emailTemplate.driverRejected({ email: driver.email, name });
  try {
    await emailHelper.sendEmail(decisionEmail);
  } catch (error) {
    errorLogger.error(`Failed to queue driver ${status} email`, error);
  }

  return driver;
};

/** Driver list page size: default 10, never more than this per request. */
const DRIVER_LIST_MAX_LIMIT = 200;
/** Deepest page served: keeps skip (page-1)*limit bounded (≤ 200k docs). */
const DRIVER_LIST_MAX_PAGE = 1000;
/** Sortable columns. Anything else could be used to infer hidden values. */
const DRIVER_SORT_FIELDS = new Set([
  "createdAt",
  "updatedAt",
  "firstName",
  "lastName",
  "email",
  "trip",
  "isOnDuty",
]);

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

/** "-trip,firstName" -> "-trip firstName _id"; unknown fields dropped. */
const toDriverSort = (value: unknown) => {
  const fields =
    typeof value === "string"
      ? value
          .split(/[\s,]+/)
          .filter((field) => DRIVER_SORT_FIELDS.has(field.replace(/^-/, "")))
      : [];
  if (!fields.length) fields.push("-createdAt");
  // Unique tie-breaker so rows with equal values never repeat across pages.
  return `${fields.join(" ")} _id`;
};

const getAllDriverFromDB = async (query: Record<string, any>) => {
  // Only pass what this list supports; bad page/limit fall back to safe values.
  const safeQuery: Record<string, unknown> = {
    page: Math.min(toPositiveInt(query.page, 1), DRIVER_LIST_MAX_PAGE),
    limit: Math.min(toPositiveInt(query.limit, 10), DRIVER_LIST_MAX_LIMIT),
    ...(typeof query.searchTerm === "string" && query.searchTerm.trim()
      ? { searchTerm: query.searchTerm }
      : {}),
    sort: toDriverSort(query.sort),
  };
  // Served by the { role, applicationStatus, isAdminVerifiedDriver, createdAt }
  // index: no collection scan and no in-memory sort for the default order.
  const qb = new QueryBuilder(
    User.find({
      role: USER_ROLES.DRIVER,
      isAdminVerifiedDriver: true,
      applicationStatus: "approved",
    }).select(DRIVER_HIDDEN_FIELDS),
    safeQuery,
  )
    .search(["firstName", "middleName", "lastName", "email", "contact"])
    .sort()
    .paginate();
  const [data, meta] = await Promise.all([
    qb.modelQuery.lean().exec(),
    qb.getPaginationInfo(),
  ]);

  if (!data.length) {
    return { data, meta };
  }

  // One batched query for the whole page (no N+1), via the { driverId, vehicleId } index.
  const assignments = await VehicleAssign.find({
    driverId: { $in: data.map((driver) => driver._id) },
  })
    .sort({ assignedAt: 1, _id: 1 })
    .populate("vehicleId")
    .lean();

  // Oldest → newest, so a driver with several vehicles keeps the latest one.
  const assignmentByDriver = new Map(
    assignments.map((assignment) => [String(assignment.driverId), assignment]),
  );

  const enriched = data.map((driver) => ({
    ...driver,
    vehicleAssign: assignmentByDriver.get(String(driver._id)) ?? null,
  }));

  return { data: enriched, meta };
};

export const ApplicationsServices = {
  updateDriverApplicationsStatusToDB,
  getAllDriverFromDB,
};
