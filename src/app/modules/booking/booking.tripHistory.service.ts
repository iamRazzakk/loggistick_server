/** Trip history list and its file export. */
import { Booking } from "./booking.model";
import { JwtPayload } from "jsonwebtoken";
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
    unassign,
    ...restQuery
  } = query;

  if (!restQuery.sort) {
    restQuery.sort = "-serviceDate";
  }

  const bookingFilter = await buildTripHistoryFilter(query);

  if (String(unassign).toLowerCase() === "true") {
    bookingFilter.driverId = { $in: [null] };
  }

  const qb = new QueryBuilder(Booking.find(bookingFilter), restQuery)
    .filter()
    .sort()
    .populate(["userId", "driverId", "mobilityRequirements", "payerSource"], {
      userId: "firstName lastName middleName profile",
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
    bookingFilter.driverId = { $in: [null] };
  }
  const bookings = await Booking.find(bookingFilter)
    .select(role === USER_ROLES.SUPER_ADMIN ? "+adminStatus" : "")
    .sort(query.sort || "-serviceDate")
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

export const getTripHistoryInExcelFromDB = (
  user: JwtPayload,
  query: Record<string, any>,
) =>
  runExportJob(EXPORT_TRIP_HISTORY_JOB, {
    role: user.role,
    query,
  });
