import { Request, Response, NextFunction } from "express";
import { BookingServices } from "./booking.service";
import { COUNTY_REPORT_COLUMN_NAMES, countyReportColumns } from "./booking.countyReport";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { StatusCodes } from "http-status-codes";
import { USER_ROLES } from "../../../enums/user";
import { presentQuoteForViewer } from "./booking.presenter";
import { sendDownload } from "../../../helpers/sendDownload";
import ApiError from "../../../errors/ApiErrors";
import { evaluateContractRules } from "./booking.contractRules";
import { suggestPickupTime } from "./booking.pickupSuggestion";
import { parseSelectedRouteMiles } from "./pricing/tripPricing";
import { getDrivingRouteLine } from "./pricing/routeLine";
import { JwtPayload } from "jsonwebtoken";
import { assertFundingSourceAllowed, getDataScope } from "../../../helpers/dataScope";
import { assertRiderInScope } from "../user";

/**
 * QA-17: staff limited to some Funding Sources may not price or pre-check a
 * trip for another Funding Source (403) or for a rider outside their data (404).
 */
const assertQuoteInScope = async (user: JwtPayload | undefined, countyId: unknown, userId: unknown) => {
  const scope = await getDataScope(user);
  if (!scope) return scope;
  if (countyId != null && countyId !== "") assertFundingSourceAllowed(scope, countyId);
  if (userId != null && userId !== "" && String(userId) !== String(user?.id)) {
    await assertRiderInScope(scope, String(userId));
  }
  return scope;
};

const isLngLat = (value: unknown): value is [number, number] =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((n) => typeof n === "number" && Number.isFinite(n)) &&
  // [longitude, latitude] in range: address numbers ("7201 …, 23234") are not a point.
  Math.abs(value[0]) <= 180 &&
  Math.abs(value[1]) <= 90;

const createBooking = catchAsync(async (req: Request, res: Response) => {
  const warnings: string[] = [];
  const booking = await BookingServices.createBookingIntoDB(req.user, req.body, warnings);
  sendResponse(res, {
    statusCode: StatusCodes.CREATED,
    success: true,
    message: "Booking created successfully",
    data: booking,
    warnings,
  });
});

const getAllMyBookings = catchAsync(async (req: Request, res: Response) => {
  const bookings = await BookingServices.getAllMyBookingsFromDB(
    req.user,
    req.query,
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Bookings fetched successfully",
    pagination: bookings.meta,
    data: bookings.data,
  });
});

const getAllBookings = catchAsync(async (req: Request, res: Response) => {
  const bookings = await BookingServices.getAllBookingsFromDB(
    req.user,
    req.query,
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Bookings fetched successfully",
    pagination: bookings.meta,
    data: bookings.data,
  });
});
const getAllApprovedBookings = catchAsync(
  async (req: Request, res: Response) => {
    const bookings = await BookingServices.getAllApprovedBookingsFromDB(
      req.user,
      req.query,
    );
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Approved bookings fetched successfully",
      pagination: bookings.meta,
      data: bookings.data,
    });
  },
);

const getTripHistory = catchAsync(async (req: Request, res: Response) => {
  const bookings = await BookingServices.getTripHistoryFromDB(
    req.user,
    req.query,
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Trip history fetched successfully",
    pagination: bookings.meta,
    data: bookings.data,
  });
});

const getTripHistoryInExcel = catchAsync(
  async (req: Request, res: Response) => {
    const payload = {
      ...req.query,
      ...(req.body && typeof req.body === "object" ? req.body : {}),
    };
    const file = await BookingServices.getTripHistoryInExcelFromDB(
      req.user,
      payload,
    );
    sendDownload(res, file);
  },
);

const getTripHistoryExportFields = catchAsync(
  async (req: Request, res: Response) => {
    const fields = BookingServices.getTripHistoryExportFields(req.user);
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Trip history export fields retrieved successfully",
      data: fields,
    });
  },
);

const getCountyReportFields = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Report columns retrieved successfully",
    data: await BookingServices.getCountyReportFields(req.user, req.query.countyId),
  });
});

const getCountyReportCount = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Trips in the report",
    data: await BookingServices.getCountyReportCount(req.user, {
      ...req.query,
      ...(req.body && typeof req.body === "object" ? req.body : {}),
    }),
  });
});

/** Which of these column names the report can fill (Funding Source Setup). */
const checkCountyReportColumns = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Report columns checked",
    data: { columns: countyReportColumns(req.body.columns), available: COUNTY_REPORT_COLUMN_NAMES },
  });
});

const getDaySummary = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Day summary",
    data: await BookingServices.getDaySummary(req.user, req.query),
  });
});

const logRiderCall = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: StatusCodes.CREATED,
    success: true,
    message: "Call saved",
    data: await BookingServices.logRiderCall(req.user, String(req.params.id), req.body),
  });
});

const requestWillCallReturn = catchAsync(async (req: Request, res: Response) => {
  const booking = await BookingServices.requestWillCallReturn(req.user, req.params.id);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Return ride requested. Dispatch has been notified.",
    data: booking,
  });
});

// Assign, unassign, edit, cancel and no-show all come here; `warnings` are
// plain sentences for the dashboard's one toast (QA 2026-12-22).
const updateBooking = catchAsync(async (req: Request, res: Response) => {
  const warnings: string[] = [];
  const report: { ignoredFields?: string[] } = {};
  const booking = await BookingServices.updateBookingInDB(
    req.params.id,
    req.body,
    req.user,
    warnings,
    report,
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    // QA round 8 (P0): never "updated" alone when a requested detail was not saved.
    message: report.ignoredFields?.length
      ? "Booking updated, but some changes were not saved"
      : "Booking updated successfully",
    data: booking,
    warnings,
    ignoredFields: report.ignoredFields,
  });
});

const getBookingSeries = catchAsync(async (req: Request, res: Response) => {
  const data = await BookingServices.getBookingSeriesFromDB(req.params.id, req.user);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Linked trips fetched successfully",
    data,
  });
});

/** "11 trips cancelled. 1 trip was not." */
const seriesMessage = (done: string, r: { updated: string[]; failed: unknown[]; notChanged: number }) => {
  const trips = (n: number) => `${n} ${n === 1 ? "trip" : "trips"}`;
  const left = r.failed.length + r.notChanged;
  return `${trips(r.updated.length)} ${done}${left ? `. ${trips(left)} could not be changed` : ""}`;
};

const cancelBookingSeries = catchAsync(async (req: Request, res: Response) => {
  const data = await BookingServices.cancelSeriesInDB(req.params.id, req.body, req.user);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: seriesMessage("cancelled", data),
    data,
    warnings: data.failed.map((f) => `${f.tripNumber}: ${f.message}`),
  });
});

const updateBookingSeriesTimes = catchAsync(async (req: Request, res: Response) => {
  const data = await BookingServices.updateSeriesTimesInDB(req.params.id, req.body, req.user);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: seriesMessage("updated", data),
    data,
    warnings: data.failed.map((f) => `${f.tripNumber}: ${f.message}`),
  });
});

const extendBookingSeries = catchAsync(async (req: Request, res: Response) => {
  const data = await BookingServices.extendSeriesInDB(req.params.id, req.body, req.user);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: `${data.added} trips added to the recurring booking, waiting for approval`,
    data,
  });
});

const bulkAssignDrivers = catchAsync(async (req: Request, res: Response) => {
  const result = await BookingServices.bulkAssignDriversInDB(
    req.user,
    req.body ?? {},
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: `${result.assigned} booking(s) assigned to ${result.totalDrivers} active driver(s)`,
    data: result,
  });
});

const previewBulkAssign = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Suggested drivers",
    data: await BookingServices.previewBulkAssign(req.user, req.body ?? {}),
  });
});

const getBookingById = catchAsync(async (req: Request, res: Response) => {
  const booking = await BookingServices.getBookingByIdFromDB(
    req.params.id,
    req.user,
  );

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Booking fetched successfully",
    data: booking,
  });
});

// QA 2026-12-19: the fee a cancel / no-show would charge, shown before confirming.
const getCancelPreview = catchAsync(async (req: Request, res: Response) => {
  const data = await BookingServices.getCancelPreviewFromDB(req.params.id, req.user);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Cancellation preview",
    data,
  });
});

/** Warnings an assignment would give, before it is saved (reads only). */
const getAssignCheck = catchAsync(async (req: Request, res: Response) => {
  const data = await BookingServices.getAssignCheckFromDB(
    req.params.id,
    String(req.query.driverId ?? ""),
    req.user,
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Assignment check",
    data,
  });
});

const getScheduledBookings = catchAsync(async (req: Request, res: Response) => {
  const bookings = await BookingServices.getScheduledBookingsFromDB(
    req.query,
    req.user,
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Scheduled bookings fetched successfully",
    data: bookings,
  });
});

const getSingleRiderBookingHistory = catchAsync(
  async (req: Request, res: Response) => {
    const bookings = await BookingServices.getSingleRiderBookingHistoryFromDB(
      req.params.id,
      req.user,
    );
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Single rider booking history fetched successfully",
      data: bookings,
    });
  },
);

const calculateTotalTripPrice = catchAsync(
  async (req: Request, res: Response) => {
    const pickup = req.body.pickup ?? req.body.pickupLocation;
    const dropoff = req.body.dropoff ?? req.body.dropOffLocation;
    const stop = req.body.stop ?? req.body.stopAddress;
    const tripType = req.body.tripType ?? "one-way";
    const mobilityRequirements = req.body.mobilityRequirements;
    const isRider = req.user?.role === USER_ROLES.USER;
    // A rider is always priced under their own funding source (resolved from
    // their profile); picking another county / the admin override is staff-only.
    const countyId = isRider ? undefined : req.body.countyId;
    const adminOverride = !isRider && Boolean(req.body.adminOverride);
    const userId = isRider ? req.user?.id : (req.body.userId ?? req.user?.id);
    const serviceDate = req.body.serviceDate;
    const scope = isRider ? null : await assertQuoteInScope(req.user, countyId, req.body.userId);
    const actualGpsMileage =
      req.body.actualGpsMileage == null
        ? undefined
        : Number(req.body.actualGpsMileage);

    const price = await BookingServices.calculateTotalTripPrice(
      pickup,
      dropoff,
      stop,
      tripType,
      mobilityRequirements,
      countyId,
      userId,
      serviceDate,
      actualGpsMileage,
      req.body.tripReason,
      req.body.passengerSeats == null
        ? undefined
        : Number(req.body.passengerSeats),
      adminOverride,
      adminOverride ? req.body.adminOverrideReason : undefined,
      // The map route pick is staff-only, like the county and the override.
      isRider ? undefined : parseSelectedRouteMiles(req.body.selectedRouteMiles),
      typeof req.body.pickupTime === "string" ? req.body.pickupTime : undefined,
      scope ? (id) => assertFundingSourceAllowed(scope, id) : undefined,
    );
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Total trip price calculated successfully",
      data: presentQuoteForViewer(price, req.user?.role),
    });
  },
);

/**
 * Live pre-check for the booking form: resolves the real zone from the
 * funding source geofence and returns contract-rule violations (trip reason
 * blocked inside/outside, stops, companions, trip limits) without throwing.
 */
const checkContractRules = catchAsync(async (req: Request, res: Response) => {
  const pickup = req.body.pickup ?? req.body.pickupLocation;
  const dropoff = req.body.dropoff ?? req.body.dropOffLocation;
  const stop = req.body.stop ?? req.body.stopAddress;
  if (!isLngLat(pickup) || !isLngLat(dropoff) || (stop != null && !isLngLat(stop))) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Pickup, dropoff and stop must be [longitude, latitude].",
    );
  }
  const isRider = req.user?.role === USER_ROLES.USER;
  const userId = isRider ? req.user?.id : req.body.userId;
  const scope = isRider ? null : await assertQuoteInScope(req.user, req.body.countyId, userId);
  const { county, zone, violations } = await evaluateContractRules({
    pickup,
    dropoff,
    stop: stop ?? undefined,
    countyId: isRider ? undefined : req.body.countyId,
    userId,
    serviceDate: req.body.serviceDate,
    pickupTime: req.body.pickupTime,
    tripReason: req.body.tripReason,
    passengerSeats:
      req.body.passengerSeats == null ? undefined : Number(req.body.passengerSeats),
  });
  // The Funding Source may come from the rider or the pickup point: check it too.
  if (scope) assertFundingSourceAllowed(scope, county._id);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: violations.length ? "Contract rules violated" : "Contract rules passed",
    data: {
      countyId: county._id,
      zone,
      violations,
      allowAdminOverride: Boolean(county.eligibility?.allowAdminOverride),
    },
  });
});

/**
 * Suggested pickup for an appointment: appointment − driving time (traffic)
 * − the funding source's arrival buffer. Also returns the latest time the
 * trip may be booked (pickup − minimum booking notice).
 */
const suggestPickup = catchAsync(async (req: Request, res: Response) => {
  const pickup = req.body.pickup ?? req.body.pickupLocation;
  const dropoff = req.body.dropoff ?? req.body.dropOffLocation;
  const stop = req.body.stop ?? req.body.stopAddress;
  if (!isLngLat(pickup) || !isLngLat(dropoff) || (stop != null && !isLngLat(stop))) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Pickup, dropoff and stop must be [longitude, latitude].",
    );
  }
  const isRider = req.user?.role === USER_ROLES.USER;
  const data = await suggestPickupTime({
    pickup,
    dropoff,
    stop: stop ?? undefined,
    serviceDate: String(req.body.serviceDate ?? ""),
    appointmentTime: String(req.body.appointmentTime ?? ""),
    countyId: isRider ? undefined : req.body.countyId,
    userId: isRider ? req.user?.id : req.body.userId,
    routeDurationMinutes:
      req.body.routeDurationMinutes == null ? undefined : Number(req.body.routeDurationMinutes),
  });
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Suggested pickup time",
    data,
  });
});

/**
 * Road line for the dashboard maps, from the server's Google key (Routes API).
 * The browser key may not allow Routes, and the free OSRM fallback is rate
 * limited; without either the map drew a straight line between the stops.
 * Body: { points: [[lng, lat], ...] } (2–5 points). Data: [[lng, lat], ...] or null.
 */
const getRouteLine = catchAsync(async (req: Request, res: Response) => {
  const points = req.body?.points;
  if (!Array.isArray(points) || points.length < 2 || points.length > 5 || !points.every(isLngLat)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "points must be 2 to 5 [longitude, latitude] pairs.",
    );
  }
  const line = await getDrivingRouteLine(points as [number, number][]);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: line ? "Route line" : "No driving route found",
    data: line,
  });
});

export const BookingController = {
  getCountyReportCount,
  checkCountyReportColumns,
  getDaySummary,
  logRiderCall,
  getCountyReportFields,
  getBookingSeries,
  cancelBookingSeries,
  updateBookingSeriesTimes,
  extendBookingSeries,
  getRouteLine,
  checkContractRules,
  suggestPickup,
  getCancelPreview,
  getAssignCheck,
  createBooking,
  getAllMyBookings,
  getAllBookings,
  getAllApprovedBookings,
  getTripHistory,
  getTripHistoryInExcel,
  updateBooking,
  requestWillCallReturn,
  bulkAssignDrivers,
  previewBulkAssign,
  getBookingById,
  getScheduledBookings,
  getSingleRiderBookingHistory,
  calculateTotalTripPrice,
  getTripHistoryExportFields,
};
