/** Trip history list and its file export. */
import { Booking } from "./booking.model";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import QueryBuilder from "../../builder/queryBuilder";
import { USER_ROLES } from "../../../enums/user";
import { presentBookingsForViewer } from "./booking.presenter";
import { buildTripHistoryFilter } from "./booking.query";
import {
  getExportableTripColumns,
  TripHistoryBooking,
  tripHistoryTable,
} from "./booking.export";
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

  if (String(unassign).toLowerCase() === "true") {
    // Only trips without a driver: drop the "had a driver or was closed" rule.
    delete bookingFilter.$and;
    bookingFilter.driverId = { $in: [null] };
  }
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

  return {
    data: presentBookingsForViewer(data, _user.role),
    meta,
  };
};

export const buildTripHistoryFile = async (
  role: string | undefined,
  query: Record<string, any>,
) => {
  const bookingFilter = await buildTripHistoryFilter(query);
  if (String(query.unassign ?? "").toLowerCase() === "true") {
    delete bookingFilter.$and;
    bookingFilter.driverId = { $in: [null] };
  }
  applyScope(bookingFilter, {
    userId: query.scopeUserId,
    driverId: query.scopeDriverId,
  });
  addScopeToFilter(bookingFilter, scopeFromQuery(query));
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
