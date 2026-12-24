import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import { addScopeToFilter, getDataScope } from "../../../helpers/dataScope";
import ApiError from "../../../errors/ApiErrors";
import { User } from "../user";
import QueryBuilder from "../../builder/queryBuilder";
import { USER_ROLES } from "../../../enums/user";
import { VehicleAssign } from "../vehicleassign";
import { emailTemplate } from "../../../shared/emailTemplate";
import { emailHelper } from "../../../helpers/emailHelper";
import { errorLogger } from "../../../shared/logger";
import {
  sendNotifications,
  sendPushNotification,
} from "../../../helpers/notificationsHelper";
import { NotificationEvent } from "../notification";
import { activationBlockers } from "../driverDocuments";
import { notify } from "../notify";
import { onDutyDriverIds } from "../driverduty";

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

const APPLICATION_DECISIONS = ["approved", "rejected", "info_requested"] as const;
type ApplicationDecision = (typeof APPLICATION_DECISIONS)[number];

/** Longest reason / note a reviewer can send (matches the User schema). */
export const APPLICATION_NOTE_MAX = 1000;

/** What the driver sees in the app (in-app row + push) for each decision. */
const DECISION_COPY: Record<
  ApplicationDecision,
  { event: NotificationEvent; title: string; body: (note: string) => string }
> = {
  approved: {
    event: "driver_application.approved",
    title: "Application approved",
    body: () => "Your driver application was approved. You can now go on duty and take trips.",
  },
  rejected: {
    event: "driver_application.rejected",
    title: "Application not approved",
    body: (note) => `Your driver application was not approved. Reason: ${note}`,
  },
  info_requested: {
    event: "driver_application.info_requested",
    title: "More information needed",
    body: (note) =>
      `Please update your driver application and submit it again. We need: ${note}`,
  },
};

/** QA-14 {{reason}} text of each decision. */
const DECISION_REASON: Record<ApplicationDecision, string> = {
  approved: "approved",
  rejected: "rejected",
  info_requested: "more information requested",
};

const cleanNote = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

const updateDriverApplicationsStatusToDB = async (
  id: string,
  payload: { applicationStatus?: unknown; reason?: unknown; note?: unknown },
  reviewer?: { id?: unknown; [key: string]: unknown },
) => {
  // Explicit 24-hex check (Types.ObjectId.isValid semantics vary by bson version).
  if (typeof id !== "string" || !/^[0-9a-f]{24}$/i.test(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid driver id");
  }
  const status = payload?.applicationStatus;
  if (!APPLICATION_DECISIONS.includes(status as ApplicationDecision)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'applicationStatus must be "approved", "rejected" or "info_requested"',
    );
  }
  const decision = status as ApplicationDecision;
  // Reject needs a reason, "request info" needs a note: the driver is told it.
  const note = cleanNote(decision === "rejected" ? payload.reason : payload.note);
  if (decision !== "approved" && !note) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      decision === "rejected"
        ? "A reason is required to reject an application"
        : "Say what information the driver must add",
    );
  }
  if (note.length > APPLICATION_NOTE_MAX) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `The note can be at most ${APPLICATION_NOTE_MAX} characters`,
    );
  }

  // QA-13: with "required for activation" on, every required document
  // must be approved (and not expired) first.
  if (decision === "approved") {
    const unmet = await activationBlockers(id);
    if (unmet.length) {
      const PROBLEM: Record<string, string> = {
        missing: "not uploaded",
        waiting_review: "not reviewed yet",
        rejected: "rejected",
        replacement_requested: "replacement requested",
        expired: "expired",
      };
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        `Approve the required documents first: ${unmet
          .map((req) => `${req.name} (${PROBLEM[req.problem]})`)
          .join(", ")}`,
      );
    }
  }

  // Only drivers; the verified flag always follows the decision, so a driver
  // can never be "approved but unverified" or "rejected but verified".
  const update: Record<string, unknown> = {
    $set: {
      applicationStatus: decision,
      isAdminVerifiedDriver: decision === "approved",
      applicationReviewedAt: new Date(),
      ...(decision === "rejected" ? { rejectionReason: note } : {}),
      ...(decision === "info_requested" ? { infoRequestNote: note } : {}),
    },
    $unset: {
      ...(decision !== "rejected" ? { rejectionReason: "" } : {}),
      ...(decision !== "info_requested" ? { infoRequestNote: "" } : {}),
    },
  };
  const driver = await User.findOneAndUpdate(
    { _id: id, role: USER_ROLES.DRIVER },
    update,
    { returnDocument: "after", runValidators: true, projection: DRIVER_HIDDEN_FIELDS },
  ).lean();
  if (!driver) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Driver not found");
  }

  // The decision is saved; nothing below may turn it into an error response.

  // A driver who is no longer approved must leave the dispatch pool.
  if (decision !== "approved") {
    try {
      // Loaded on use: keeps the duty queue out of this module's import graph.
      const { endDutyIfOnDuty } = await import("../driverduty");
      await endDutyIfOnDuty(id);
    } catch (error) {
      errorLogger.error(`Failed to end duty for driver ${id}`, error);
    }
  }

  // In-app notice (bell, offline-safe) + push, then the email.
  const copy = DECISION_COPY[decision];
  const body = copy.body(note);
  try {
    await sendNotifications({
      text: copy.title,
      description: body,
      sender: reviewer?.id ?? driver._id,
      receiver: driver._id,
      recipientRole: USER_ROLES.DRIVER,
      referenceId: id,
      screen: "driver_application",
      type: "user",
      event: copy.event,
      entityType: "driver_application",
      entityId: id,
    });
  } catch (error) {
    errorLogger.error(`Failed to save driver ${decision} notice`, error);
  }
  try {
    await sendPushNotification({
      userIds: String(driver._id),
      title: copy.title,
      body,
      data: {
        screen: "driver_application",
        event: copy.event,
        referenceId: id,
        applicationStatus: decision,
      },
    });
  } catch (error) {
    errorLogger.error(`Failed to queue driver ${decision} push`, error);
  }

  const name =
    `${driver.firstName ?? ""} ${driver.middleName ? driver.middleName + " " : ""}${driver.lastName ?? ""}`.trim() ||
    "there";
  const decisionEmail =
    decision === "approved"
      ? emailTemplate.driverApproved({ email: driver.email, name })
      : decision === "rejected"
        ? emailTemplate.driverRejected({ email: driver.email, name, reason: note })
        : emailTemplate.driverInfoRequested({ email: driver.email, name, note });
  try {
    await emailHelper.sendEmail(decisionEmail);
  } catch (error) {
    errorLogger.error(`Failed to queue driver ${decision} email`, error);
  }

  // QA-14 N-06/07/08: SMS to the driver + staff dashboard (email/push above).
  void notify("driver_application.decided", {
    userId: driver._id,
    entityType: "driver_application",
    entityId: id,
    actorId: reviewer?.id,
    vars: {
      name,
      reason: DECISION_REASON[decision],
    },
    dedupeKey: `driver_application.decided:${id}:${decision}:${Date.now()}`,
  });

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

/**
 * All trips of each driver, as on the driver's profile. The saved `trip`
 * number on the user is never updated, so every row said "0 total".
 */
const tripTotals = async (driverIds: unknown[], user?: JwtPayload) => {
  // Loaded on use: the booking module imports drivers and duty.
  const { Booking } = await import("../booking");
  const rows = await Booking.aggregate<{ _id: unknown; count: number }>([
    {
      $match: addScopeToFilter(
        { driverId: { $in: driverIds } } as Record<string, unknown>,
        await getDataScope(user),
      ),
    },
    { $group: { _id: "$driverId", count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), row.count]));
};

const getAllDriverFromDB = async (query: Record<string, any>, user?: JwtPayload) => {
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
    qb.modelQuery.lean<Record<string, any>[]>().exec(),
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

  // QA 12/22 round 3 (R3-2): "on duty" here is the same thing Operations
  // counts (an open duty session), not the copy on the user, which can be
  // left behind. If duty can't be read, the saved value is shown.
  let onDuty: Set<string> | null = null;
  try {
    onDuty = await onDutyDriverIds(data.map((driver) => driver._id));
  } catch (error) {
    errorLogger.error("Driver list: on-duty lookup failed", error);
  }

  let totals: Map<string, number> | null = null;
  try {
    totals = await tripTotals(data.map((driver) => driver._id), user);
  } catch (error) {
    errorLogger.error("Driver list: trip totals failed", error);
  }

  const enriched = data.map((driver) => ({
    ...driver,
    ...(totals ? { trip: totals.get(String(driver._id)) ?? 0 } : {}),
    ...(onDuty ? { isOnDuty: onDuty.has(String(driver._id)) } : {}),
    vehicleAssign: assignmentByDriver.get(String(driver._id)) ?? null,
  }));

  return { data: enriched, meta };
};

export const ApplicationsServices = {
  updateDriverApplicationsStatusToDB,
  getAllDriverFromDB,
};
