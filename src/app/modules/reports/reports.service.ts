import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../errors/ApiErrors";
import QueryBuilder from "../../builder/queryBuilder";
import { IReports } from "./reports.interface";
import { Reports } from "./reports.model";
import { Booking } from "../booking";
import { User } from "../user";
import { County } from "../serviceAndTariff";
import { randomUUID } from "crypto";
import { emailTemplate } from "../../../shared/emailTemplate";
import { reportAssignedQueue } from "../../../queue/email.queue";
import { USER_ROLES } from "../../../enums/user";
import {
  DataScope,
  fundingSourceFilter,
  getDataScope,
} from "../../../helpers/dataScope";
import { notify } from "../notify";
import { errorLogger } from "../../../shared/logger";

/** QA-14 N-94: words that make a report urgent (accident, injury, SOS…). */
const URGENT_REPORT = /\b(accident|collision|crash|injur(?:y|ies|ed)|hurt|emergency|sos|911)\b/i;
export const isUrgentReport = (reason: string, filedByDriver: boolean) =>
  filedByDriver || URGENT_REPORT.test(reason);

type ReportDeadlines = {
  complaintResponseDeadlineHours?: number;
  safetyIncidentReportingDeadlineHours?: number;
};

/**
 * Funding Source Setup → Reporting: safety incidents 24 h, everything else is a
 * complaint, 72 h (both can be changed there; 0 = no deadline).
 */
export const respondByFor = (
  category: string | undefined,
  reason: string,
  deadlines?: ReportDeadlines | null,
  now = Date.now(),
): Date | undefined => {
  const safety = category
    ? ["safety", "medical", "vehicle"].includes(category)
    : URGENT_REPORT.test(reason);
  const hours = safety
    ? (deadlines?.safetyIncidentReportingDeadlineHours ?? 24)
    : (deadlines?.complaintResponseDeadlineHours ?? 72);
  return hours > 0 ? new Date(now + hours * 3_600_000) : undefined;
};

const nameOfUser = async (id: unknown) => {
  if (!isObjectId(String(id ?? ""))) return "";
  const u = await User.findById(String(id)).select("firstName lastName email").lean<{
    firstName?: string;
    lastName?: string;
    email?: string;
  }>();
  return [u?.firstName, u?.lastName].filter(Boolean).join(" ").trim() || u?.email || "";
};

/**
 * QA-17: a report belongs to a Funding Source through its trip. Staff limited
 * to some Funding Sources only see, change or file reports on those trips; any
 * other report answers 404, so its existence is not revealed.
 */
const assertTripInScope = async (scope: DataScope | null, tripId: unknown, message: string) => {
  if (!scope) return;
  const inScope = tripId
    ? await Booking.exists({ $and: [{ _id: tripId }, fundingSourceFilter(scope)] })
    : null;
  if (!inScope) throw new ApiError(StatusCodes.NOT_FOUND, message);
};

const reportScopeFilter = async (scope: DataScope | null): Promise<Record<string, unknown>> => {
  if (!scope) return {};
  const reportedTripIds = await Reports.distinct("tripId");
  const tripIds = await Booking.distinct("_id", {
    $and: [{ _id: { $in: reportedTripIds } }, fundingSourceFilter(scope)],
  });
  return { tripId: { $in: tripIds } };
};

/** Strict 24-hex check (Types.ObjectId.isValid accepts any 12-char string). */
const isObjectId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);

const assertReportId = (id: unknown) => {
  if (!isObjectId(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid report id");
  }
};

const STAFF_ROLES = new Set<string>([USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER]);
const MAX_PAGE_SIZE = 200;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

/** Reports can only be assigned to staff (the assignee gets an email with it). */
const assertStaffAssignee = async (assignedUserId: unknown) => {
  if (!isObjectId(assignedUserId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid assignedUserId");
  }
  const assignee = await User.findById(assignedUserId).lean();
  if (!assignee || !STAFF_ROLES.has(String(assignee.role))) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "A report can only be assigned to an admin or dispatcher",
    );
  }
  return assignee;
};

const createReportIntoDB = async (user: JwtPayload, payload: IReports) => {
  const tripId = String(payload?.tripId ?? "");
  const reportedId = String(payload?.userId ?? "");
  if (!isObjectId(tripId) || !isObjectId(reportedId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Valid tripId and userId are required");
  }
  const trip = await Booking.findById(tripId).select("userId driverId countyId").lean();
  if (!trip) throw new ApiError(StatusCodes.NOT_FOUND, "Trip not found");
  await assertTripInScope(await getDataScope(user), tripId, "Trip not found");

  // A report is about one party of that trip (its rider or its driver)…
  const parties = [trip.userId, trip.driverId].filter(Boolean).map(String);
  const isStaff = STAFF_ROLES.has(String(user.role));
  if (!isStaff && !parties.includes(String(user.id))) {
    // …and riders / drivers may only report trips they were on.
    throw new ApiError(StatusCodes.FORBIDDEN, "You can only report your own trips");
  }
  if (!parties.includes(reportedId) || reportedId === String(user.id)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "The reported user must be the other person on this trip",
    );
  }

  // Whitelist: status, assignee and internal note are staff-only fields.
  const reason = String(payload.reason ?? "").trim();
  const doc: Record<string, unknown> = {
    userId: reportedId,
    tripId,
    reason,
    reportedBy: user.id,
  };
  if (typeof payload.documents === "string") doc.documents = payload.documents;
  // Everyone may say what kind of incident it was and when; the rest is staff's.
  const county = trip.countyId
    ? await County.findById(trip.countyId).select("reporting").lean<{ reporting?: ReportDeadlines }>()
    : null;
  const category = payload.category ?? undefined;
  if (category) doc.category = category;
  if (payload.occurredAt) doc.occurredAt = payload.occurredAt;
  doc.respondBy = respondByFor(category, reason, county?.reporting);
  if (isStaff) {
    if (payload.severity) doc.severity = payload.severity;
    if (payload.evidence) doc.evidence = payload.evidence;
    if (payload.outcome) doc.outcome = payload.outcome;
    if (typeof payload.internalNote === "string") doc.internalNote = payload.internalNote;
    if (payload.reportStatus) doc.reportStatus = payload.reportStatus;
    if (payload.assignedUserId) {
      await assertStaffAssignee(String(payload.assignedUserId));
      doc.assignedUserId = String(payload.assignedUserId);
    }
  }

  const report = await Reports.create(doc);
  if (!report) {
    throw new ApiError(
      StatusCodes.INTERNAL_SERVER_ERROR,
      "Failed to create report",
    );
  }
  // QA-14 N-92/94/96: reporter confirmation + staff; accidents, injuries,
  // emergencies and driver incident reports are also urgent.
  try {
    const name = (await nameOfUser(user.id)) || "Someone";
    const ctx = {
      countyId: (trip as { countyId?: unknown }).countyId,
      entityType: "report" as const,
      entityId: report._id,
      vars: { name, reason: reason || "a problem", details: "" },
    };
    void notify("report.submitted", {
      ...ctx,
      userId: user.id,
      // Staff filing a report need no confirmation of their own.
      actorId: isStaff ? user.id : undefined,
    });
    const byDriver = trip.driverId != null && String(trip.driverId) === String(user.id);
    if (isUrgentReport(reason, byDriver) || doc.severity === "high") void notify("report.urgent", ctx);
  } catch (error) {
    errorLogger.error(`Report notice failed for ${String(report._id)}`, error);
  }
  return report;
};
const getAllReportsFromDB = async (query: Record<string, any>, user?: JwtPayload) => {
  const { tripType, ...restQuery } = query;
  const inScope = await reportScopeFilter(await getDataScope(user));
  const filter: Record<string, unknown> = Object.keys(inScope).length ? { $and: [inScope] } : {};
  if (tripType) {
    // Only trips that have a report (R ids), not every booking of that type.
    const reportedTripIds = await Reports.distinct("tripId");
    const tripIds = await Booking.find({
      _id: { $in: reportedTripIds },
      tripType: String(tripType) as "one-way" | "round-trip",
    }).distinct("_id");
    filter.tripId = { $in: tripIds };
  }
  const qb = new QueryBuilder(
    Reports.find(filter).populate([
      { path: "tripId", select: "tripType serviceDate pickupTime bookingStatus" },
      { path: "assignedUserId", select: "firstName lastName email" },
      { path: "reportedBy", select: "firstName middleName lastName email" },
      { path: "userId", select: "firstName middleName lastName email" },
    ]),
    restQuery,
  )
    .search(["reportStatus"])
    .fields()
    .filter()
    .sort()
    .paginate();
  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};
const getMyReportsFromDB = async (
  user: JwtPayload,
  query: Record<string, any>,
) => {
  // Ownership filter must not be overridable: a later .find({ reportedBy })
  // from QueryBuilder.filter() replaces this key (IDOR), so only pass
  // paging/sort/status through.
  const safeQuery: Record<string, unknown> = {
    page: toPositiveInt(query.page, 1),
    limit: Math.min(toPositiveInt(query.limit, 10), MAX_PAGE_SIZE),
    ...(typeof query.sort === "string" ? { sort: query.sort } : {}),
    ...(typeof query.fields === "string" ? { fields: query.fields } : {}),
    ...(typeof query.reportStatus === "string" ? { reportStatus: query.reportStatus } : {}),
  };
  const qb = new QueryBuilder(
    Reports.find({ reportedBy: user.id }).populate("tripId"),
    safeQuery,
  )
    .fields()
    .filter()
    .sort()
    .paginate();
  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};
/** 404 when the report does not exist or its trip is outside the user's data. */
const assertReportInScope = async (id: string, user?: JwtPayload) => {
  const scope = await getDataScope(user);
  if (!scope) return;
  const report = await Reports.findById(id).select("tripId").lean<{ tripId?: unknown }>();
  await assertTripInScope(scope, report?.tripId, "Report not found");
};

const getReportByIdFromDB = async (id: string, user?: JwtPayload) => {
  assertReportId(id);
  await assertReportInScope(id, user);
  const report = await Reports.findById(id).populate("tripId");
  if (!report) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Report not found");
  }
  return report;
};
const updateReportInDB = async (id: string, body: Partial<IReports>, user?: JwtPayload) => {
  assertReportId(id);
  await assertReportInScope(id, user);
  // Staff can change the workflow fields only — never who reported whom or
  // which trip it is about.
  const payload: Partial<IReports> = {};
  if (body?.reportStatus !== undefined) payload.reportStatus = body.reportStatus;
  if (body?.internalNote !== undefined) payload.internalNote = body.internalNote;
  if (body?.documents !== undefined) payload.documents = body.documents;
  for (const key of ["category", "severity", "occurredAt", "evidence", "outcome"] as const) {
    if (body?.[key] !== undefined) Object.assign(payload, { [key]: body[key] });
  }
  if (body?.assignedUserId !== undefined) payload.assignedUserId = body.assignedUserId;

  const reportData = await Reports.findById(id).lean<IReports>();
  if (!reportData) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Report not found");
  }

  const isNewlyAssigned =
    Boolean(payload.assignedUserId) &&
    reportData.assignedUserId?.toString() !==
      payload.assignedUserId?.toString();

  const isNoteUpdated =
    Boolean(payload.internalNote) &&
    payload.internalNote !== reportData.internalNote;

  const targetUserId = payload.assignedUserId || reportData.assignedUserId;

  let assignedUser: any = null;
  if (isNewlyAssigned) {
    assignedUser = await assertStaffAssignee(String(payload.assignedUserId));
  } else if (isNoteUpdated && targetUserId) {
    assignedUser = await User.findById(targetUserId).lean();
  }

  // Another kind of incident can have another deadline, from the filing time.
  if (payload.category !== undefined && payload.category !== reportData.category) {
    const trip = await Booking.findById(reportData.tripId).select("countyId").lean();
    const county = trip?.countyId
      ? await County.findById(trip.countyId).select("reporting").lean<{ reporting?: ReportDeadlines }>()
      : null;
    const filedAt = (reportData as { createdAt?: Date }).createdAt;
    payload.respondBy = respondByFor(
      payload.category,
      reportData.reason,
      county?.reporting,
      filedAt ? new Date(filedAt).getTime() : Date.now(),
    );
  }

  const report = await Reports.findByIdAndUpdate(
    id,
    { $set: payload },
    { returnDocument: "after", runValidators: true },
  );
  if (!report) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Report not found");
  }

  if ((isNewlyAssigned || isNoteUpdated) && assignedUser) {
    const emailJobId = randomUUID();
    const fullName = [assignedUser.firstName, assignedUser.lastName]
      .filter(Boolean)
      .join(" ")
      .trim();

    const subject = isNewlyAssigned
      ? "Report assigned to you"
      : "Report update: New note added";

    const createReportTemplate = emailTemplate.reportAssigned({
      email: assignedUser.email,
      name: fullName || "User",
      reportId: `#LOGISS-${report._id.toString().slice(-6)}`,
      reportTitle: report.reason,
      reportDescription: report.internalNote || "",
      reportStatus: report.reportStatus,
      reportCreatedAt:
        (report as any).createdAt?.toLocaleString() ||
        new Date().toLocaleString(),
    });

    const emailData = {
      jobId: emailJobId,
      to: createReportTemplate.to,
      subject: subject,
      html: createReportTemplate.html,
      type: "report_assigned",
    };

    await reportAssignedQueue.add("report-assigned", emailData);
  }

  // QA-14 N-97/98: the reporter hears that the report's status changed.
  if (payload.reportStatus !== undefined && payload.reportStatus !== reportData.reportStatus) {
    try {
      void notify("report.resolved", {
        userId: reportData.reportedBy,
        entityType: "report",
        entityId: report._id,
        actorId: user?.id,
        vars: {
          name: await nameOfUser(reportData.reportedBy),
          reason: report.reason,
          details: report.reportStatus,
        },
        dedupeKey: `report.resolved:${String(report._id)}:${report.reportStatus}:${Date.now()}`,
      });
    } catch (error) {
      errorLogger.error(`Report status notice failed for ${String(report._id)}`, error);
    }
  }

  return report;
};

const deleteReportFromDB = async (id: string, user?: JwtPayload) => {
  assertReportId(id);
  await assertReportInScope(id, user);
  const report = await Reports.findByIdAndDelete(id);
  if (!report) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Report not found");
  }
  return report;
};
export const ReportsServices = {
  createReportIntoDB,
  getAllReportsFromDB,
  getMyReportsFromDB,
  getReportByIdFromDB,
  updateReportInDB,
  deleteReportFromDB,
};
