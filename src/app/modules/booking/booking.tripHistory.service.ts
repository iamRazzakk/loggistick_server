/** Trip history list and its file export. */
import { Booking } from "./booking.model";
import { showReturnLegTime } from "./booking.returnTime";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import QueryBuilder from "../../builder/queryBuilder";
import { USER_ROLES } from "../../../enums/user";
import { presentBookingsForViewer } from "./booking.presenter";
import { applyAssignedFilter, buildTripHistoryFilter } from "./booking.query";
import {
  getExportableTripColumns,
  TripHistoryBooking,
  tripHistoryTable,
} from "./booking.export";
import {
  COUNTY_REPORT_STATUSES,
  countyReportColumns,
  countyReportTable,
} from "./booking.countyReport";
import { countyIdsFromQuery } from "./booking.query";
import { County } from "../serviceAndTariff";
import { RiderEligibility } from "../riderEligibility";
import { timeZoneOf } from "../../../util/businessTime";
import ApiError from "../../../errors/ApiErrors";
import { StatusCodes } from "http-status-codes";
import {
  exportTypeFromQuery,
  writeTabularExport,
} from "../../../shared/tabularExport";
import { runExportJob } from "../../../helpers/runExportJob";
import { EXPORT_TRIP_HISTORY_JOB } from "../../../queue/export.queue";
import { pageParams, withoutOwnerKeys } from "./booking.read.service";
import {
  DATA_SCOPE_QUERY_KEYS,
  addScopeToFilter,
  assertRecordInScope,
  getDataScope,
  scopeFromQuery,
  scopeToQuery,
} from "../../../helpers/dataScope";

/** Map + table ask for up to 200 rows; never more per request. */
const TRIP_HISTORY_MAX_LIMIT = 200;

/** Sortable columns. Anything else (e.g. internalPrivateNote) is an ordering oracle. */
const TRIP_SORT_FIELDS = new Set([
  "serviceDate",
  "pickupTime",
  "appointmentTime",
  "createdAt",
  "updatedAt",
  "bookingStatus",
  "paymentStatus",
  "tripType",
  "totalPrice",
  "passengerCoPay",
]);

export const toTripSort = (value: unknown) => {
  const fields =
    typeof value === "string"
      ? value
          .split(/[\s,]+/)
          .filter((field) => TRIP_SORT_FIELDS.has(field.replace(/^-/, "")))
      : [];
  return fields.length ? fields.join(" ") : "-serviceDate";
};

/** Internal keys the export job uses to carry the caller's scope. */
const SCOPE_KEYS = ["scopeUserId", "scopeDriverId", ...DATA_SCOPE_QUERY_KEYS] as const;

/**
 * Riders see only their trips, drivers only theirs (the route admits both and
 * the filter used to ignore who was asking). Applied last, so no query param
 * (driverId, unassign, ids…) can widen it.
 */
const applyScope = (
  filter: Record<string, unknown>,
  scope: { userId?: unknown; driverId?: unknown },
) => {
  if (typeof scope.userId === "string" && Types.ObjectId.isValid(scope.userId)) {
    filter.userId = new Types.ObjectId(scope.userId);
  }
  if (typeof scope.driverId === "string" && Types.ObjectId.isValid(scope.driverId)) {
    filter.driverId = new Types.ObjectId(scope.driverId);
  }
  return filter;
};

const scopeOf = (user: JwtPayload) => ({
  userId: user.role === USER_ROLES.USER ? String(user.id) : undefined,
  driverId: user.role === USER_ROLES.DRIVER ? String(user.id) : undefined,
});

// trip history
export const getTripHistoryFromDB = async (
  _user: JwtPayload,
  query: Record<string, any>,
) => {
  const {
    searchTerm: _searchTerm,
    serviceDate: _serviceDate,
    startDate: _startDate,
    endDate: _endDate,
    selectedDate: _selectedDate,
    selectedDates: _selectedDates,
    date: _date,
    from: _from,
    to: _to,
    ids: _ids,
    bookingIds: _bookingIds,
    tripIds: _tripIds,
    selectedIds: _selectedIds,
    fields: _fields,
    selectedFields: _selectedFields,
    columns: _columns,
    driverId: _driverId,
    countyId: _countyId,
    // Old payer filters are ignored (trips are filtered by county now).
    payerSource: _payerSource,
    payerId: _payerId,
    scopeUserId: _scopeUserId,
    scopeDriverId: _scopeDriverId,
    scopeCountyIds: _scopeCountyIds,
    scopePrivatePay: _scopePrivatePay,
    unassign,
    sort,
    ...restQuery
  } = withoutOwnerKeys(query);

  const bookingFilter = await buildTripHistoryFilter(query);

  applyAssignedFilter(bookingFilter, unassign);
  applyScope(bookingFilter, scopeOf(_user));
  // QA-17: only the user's Funding Sources ($and, so ?countyId= only narrows).
  addScopeToFilter(bookingFilter, await getDataScope(_user));

  const qb = new QueryBuilder(Booking.find(bookingFilter), {
    ...restQuery,
    sort: toTripSort(sort),
    ...pageParams(query, TRIP_HISTORY_MAX_LIMIT),
  })
    .filter()
    .sort()
    .populate(["userId", "driverId", "mobilityRequirements", "payerSource"], {
      // QA 2026-12-19: phone and date of birth for the trip editor (Phone / Age).
      userId: "firstName lastName middleName profile contact dateOfBirth",
      driverId: "firstName lastName middleName profile",
      mobilityRequirements: "name price icon",
      payerSource: "name type",
    })
    .fields()
    .paginate();

  qb.modelQuery.populate([
    {
      path: "countyId",
      select: "name programName",
    },
  ]);

  const [data, meta] = await Promise.all([
    qb.modelQuery.lean().exec(),
    qb.getPaginationInfo(),
  ]);

  await showReturnLegTime(data);
  return {
    data: presentBookingsForViewer(data, _user.role),
    meta,
  };
};

type ReportCounty = {
  _id: Types.ObjectId;
  timezone?: string | null;
  reporting?: { templateName?: string; columns?: string[] };
};

/** The one Funding Source a county report is for. */
const reportCounty = async (countyId: unknown): Promise<ReportCounty> => {
  const ids = countyIdsFromQuery(countyId as string);
  const county =
    ids.length === 1
      ? ((await County.findById(ids[0]).select("reporting timezone").lean()) as ReportCounty | null)
      : null;
  if (!county) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Choose one funding source to export its report.",
    );
  }
  return county;
};

/** Only trips a funding source is billed for go in its report. */
const onlyReportable = (filter: Record<string, unknown>) => {
  filter.$and = [
    ...((filter.$and as unknown[]) ?? []),
    { bookingStatus: { $in: COUNTY_REPORT_STATUSES }, isApproved: { $ne: "rejected" } },
  ];
  return filter;
};

/**
 * GET /booking/history/county-report-count: how many of the filtered trips the
 * report will hold (QA 25 Dec 2026: the dialog promised 5, the file had 3).
 * Same filter as the export, so the numbers can't drift apart.
 */
export const getCountyReportCount = async (user: JwtPayload, query: Record<string, any>) => {
  const county = await reportCounty(query.countyId);
  const scope = await getDataScope(user);
  assertRecordInScope(scope, county._id, "Funding source not found");
  const filterOf = async () => {
    const filter = await buildTripHistoryFilter(query);
    applyAssignedFilter(filter, query.unassign);
    return addScopeToFilter(filter, scope);
  };
  const [filtered, included] = await Promise.all([
    Booking.countDocuments(await filterOf()),
    Booking.countDocuments(onlyReportable(await filterOf())),
  ]);
  return { filtered, included };
};

/** GET /booking/history/county-report-fields?countyId= */
export const getCountyReportFields = async (user: JwtPayload, countyId: unknown) => {
  const county = await reportCounty(countyId);
  assertRecordInScope(await getDataScope(user), county._id, "Funding source not found");
  return {
    templateName: county.reporting?.templateName?.trim() || "County Report",
    /** False = Funding Source Setup has no columns; the standard ones are used. */
    configured: Boolean(county.reporting?.columns?.length),
    columns: countyReportColumns(county.reporting?.columns),
  };
};

const isTrue = (value: unknown) => String(value ?? "").toLowerCase() === "true";

export const buildTripHistoryFile = async (
  role: string | undefined,
  query: Record<string, any>,
) => {
  const bookingFilter = await buildTripHistoryFilter(query);
  applyAssignedFilter(bookingFilter, query.unassign);
  applyScope(bookingFilter, {
    userId: query.scopeUserId,
    driverId: query.scopeDriverId,
  });
  addScopeToFilter(bookingFilter, scopeFromQuery(query));
  // The Funding Source's own report: billable trips only, its own columns.
  const county = isTrue(query.countyReport) ? await reportCounty(query.countyId) : null;
  if (county) onlyReportable(bookingFilter);
  const bookings = await Booking.find(bookingFilter)
    .select(role === USER_ROLES.SUPER_ADMIN ? "+adminStatus" : "")
    .sort(toTripSort(query.sort))
    .populate([
      { path: "userId", select: "firstName lastName" },
      { path: "driverId", select: "firstName lastName" },
      { path: "mobilityRequirements", select: "name" },
      { path: "payerSource", select: "name type" },
      {
        path: "countyId",
        select: "name programName",
      },
    ])
    .lean();
  await showReturnLegTime(bookings);

  if (county) {
    const riders = bookings.flatMap((b) => {
      const riderId = (b.userId as { _id?: Types.ObjectId } | null)?._id;
      return riderId ? [riderId] : [];
    });
    const approvals = (await RiderEligibility.find({
      countyId: county._id,
      linkedUserId: { $in: riders },
    })
      .select("authorizationId linkedUserId")
      .lean()) as { authorizationId: string; linkedUserId?: unknown }[];
    return writeTabularExport({
      format: exportTypeFromQuery(query),
      ...countyReportTable(
        bookings as TripHistoryBooking[],
        { templateName: county.reporting?.templateName, columns: county.reporting?.columns },
        {
          authorizationIds: new Map(
            approvals.map((a) => [String(a.linkedUserId), a.authorizationId]),
          ),
          timeZone: timeZoneOf(county),
        },
      ),
    });
  }

  const selectedFields = query.fields ?? query.selectedFields ?? query.columns;

  return writeTabularExport({
    format: exportTypeFromQuery(query),
    ...tripHistoryTable(bookings as TripHistoryBooking[], role, selectedFields),
  });
};

export const getTripHistoryExportFields = (user: JwtPayload) =>
  getExportableTripColumns(user.role);

export const getTripHistoryInExcelFromDB = async (
  user: JwtPayload,
  query: Record<string, any>,
) => {
  // The worker only gets (role, query): carry the caller's scope inside the
  // query, after dropping any scope key the client sent itself.
  // Riders and drivers get their own trips, never a funding source's report.
  if (isTrue(query.countyReport)) {
    if (user.role !== USER_ROLES.SUPER_ADMIN && user.role !== USER_ROLES.DISPATCHER) {
      throw new ApiError(StatusCodes.FORBIDDEN, "Only staff can export this report.");
    }
    // Refused here, before a job is queued.
    await getCountyReportFields(user, query.countyId);
  }
  const scopedQuery: Record<string, any> = { ...query };
  for (const key of SCOPE_KEYS) delete scopedQuery[key];
  const scope = scopeOf(user);
  if (scope.userId) scopedQuery.scopeUserId = scope.userId;
  if (scope.driverId) scopedQuery.scopeDriverId = scope.driverId;
  Object.assign(scopedQuery, scopeToQuery(await getDataScope(user)));
  return runExportJob(EXPORT_TRIP_HISTORY_JOB, {
    role: user.role,
    query: scopedQuery,
  });
};
