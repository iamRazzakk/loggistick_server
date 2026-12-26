import express from "express";
import { BookingController } from "./booking.controller";
import auth from "../../middlewares/auth";
import checkDispatcherRoute, {
  requireDispatcherAction,
} from "../../middlewares/checkDispatcherRoute";
import { checkBookingCreate, checkBookingUpdate } from "./booking.permissions";
import { USER_ROLES } from "../../../enums/user";
import validateRequest from "../../middlewares/validateRequest";
import { BookingValidations } from "./booking.validation";
import { getLiveTrips } from "./booking.live";

const router = express.Router();

router
  .route("/")
  // create booking API
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN, USER_ROLES.USER),
    // QA-17: dispatchers need Bookings "create" (+ assign / override when
    // used). Before validation, so schema defaults don't count as edits.
    checkBookingCreate,
    validateRequest(BookingValidations.createBookingZodSchema),
    BookingController.createBooking,
  )
  // all pending bookings API (every rider's request: staff only; drivers
  // could read the whole queue, and dispatchers skipped their page scope)
  .get(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    checkDispatcherRoute("/bookings"),
    BookingController.getAllBookings,
  );
// ready to assign bookings API
router
  .route("/approved")
  .get(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/bookings"),
    BookingController.getAllApprovedBookings,
  );
// my bookings API
router
  .route("/my")
  .get(
    auth(
      USER_ROLES.DISPATCHER,
      USER_ROLES.DRIVER,
      USER_ROLES.SUPER_ADMIN,
      USER_ROLES.USER,
    ),
    checkDispatcherRoute("/bookings"),
    BookingController.getAllMyBookings,
  );

// Trip History page (Show Map + Export toolbar)
// Shared optional query for list, map, and file:
//   startDate, endDate = yyyy-MM-dd on booking.serviceDate
//   countyId = County._id (single id or comma list) → booking.countyId
//   searchTerm, driverId, unassign, sort, page, limit
const tripHistoryAuth = [
  auth(
    USER_ROLES.DISPATCHER,
    USER_ROLES.DRIVER,
    USER_ROLES.SUPER_ADMIN,
    USER_ROLES.USER,
  ),
  checkDispatcherRoute("/trips"),
] as const;
// Downloading a file needs Trip History "export".
const tripExportAuth = [
  auth(
    USER_ROLES.DISPATCHER,
    USER_ROLES.DRIVER,
    USER_ROLES.SUPER_ADMIN,
    USER_ROLES.USER,
  ),
  requireDispatcherAction("export", "/trips"),
] as const;

// GET /api/v1/booking/history — table + map JSON
router
  .route("/history")
  .get(...tripHistoryAuth, BookingController.getTripHistory);

// GET /api/v1/booking/history/export-fields — exportable fields list for current role
router
  .route("/history/export-fields")
  .get(...tripHistoryAuth, BookingController.getTripHistoryExportFields);

// GET /api/v1/booking/history/county-report-fields?countyId= — the funding source's report columns
router
  .route("/history/county-report-fields")
  .get(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    requireDispatcherAction("export", "/trips"),
    BookingController.getCountyReportFields,
  );

// POST, not GET: a hand-picked selection can be long. Reads only.
router
  .route("/history/county-report-count")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    requireDispatcherAction("export", "/trips"),
    BookingController.getCountyReportCount,
  );
router
  .route("/history/county-report-check")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    requireDispatcherAction("view", "/funding-source-setup"),
    validateRequest(BookingValidations.countyReportCheckZodSchema),
    BookingController.checkCountyReportColumns,
  );
// One service day: count per status and its trips (daily summary / unresolved alerts).
router
  .route("/day-summary")
  .get(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    checkDispatcherRoute("/bookings"),
    BookingController.getDaySummary,
  );

// GET /api/v1/booking/history/export?type=excel|csv|pdf — file download
// POST /api/v1/booking/history/export — file download with JSON body
// GET /api/v1/booking/history/excel — same handler (legacy path)
router
  .route("/history/export")
  .get(...tripExportAuth, BookingController.getTripHistoryInExcel)
  .post(...tripExportAuth, BookingController.getTripHistoryInExcel);
router
  .route("/history/excel")
  .get(...tripExportAuth, BookingController.getTripHistoryInExcel)
  .post(...tripExportAuth, BookingController.getTripHistoryInExcel);
// Live Trips page: every trip with a driver that is not finished (QA round 5 #1)
router
  .route("/live")
  .get(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    checkDispatcherRoute("/live"),
    getLiveTrips,
  );
// scheduled bookings
router
  .route("/scheduled")
  .get(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.DRIVER, USER_ROLES.SUPER_ADMIN),
    checkDispatcherRoute("/schedule"),
    BookingController.getScheduledBookings,
  );
// randomly assign active (on-duty) drivers to unassigned bookings, one by one
router
  .route("/bulk-assign")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    requireDispatcherAction("assign", "/bookings"),
    validateRequest(BookingValidations.bulkAssignZodSchema),
    BookingController.bulkAssignDrivers,
  );
// the same plan, shown before it is saved
router
  .route("/bulk-assign-preview")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    requireDispatcherAction("assign", "/bookings"),
    validateRequest(BookingValidations.bulkAssignZodSchema),
    BookingController.previewBulkAssign,
  );
// road line for the dashboard maps (server Google key)
router
  .route("/route-line")
  .post(auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN), BookingController.getRouteLine);
// live contract-rule check for the booking form (zone from real geofence)
router
  .route("/check-rules")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN, USER_ROLES.USER),
    BookingController.checkContractRules,
  );
// suggested pickup from appointment time + driving time + arrival buffer
router
  .route("/suggest-pickup")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN, USER_ROLES.USER),
    BookingController.suggestPickup,
  );
// calculate total trip price
router
  .route("/calculate-price")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN, USER_ROLES.USER),
    // Dispatchers need the "Fare & Payment" route; the fare is still
    // calculated by the server when the booking is created.
    // A price quote only reads: "view" on the Fare & Payment step.
    requireDispatcherAction("view", "/bookings/fare-payment"),
    BookingController.calculateTotalTripPrice,
  );
// QA 2026-12-19: staff see the actual cancel / no-show fee before confirming.
router
  .route("/:id/cancel-preview")
  .get(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    checkDispatcherRoute("/bookings"),
    BookingController.getCancelPreview,
  );
// QA 23 Dec 2026: conflicts / no vehicle / off duty, shown before the assign is saved.
router
  .route("/:id/assign-check")
  .get(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    checkDispatcherRoute("/bookings"),
    BookingController.getAssignCheck,
  );
// QA 23 Dec 2026: both legs of a round trip / the trips of a recurring booking.
router
  .route("/:id/series")
  .get(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    checkDispatcherRoute("/bookings"),
    BookingController.getBookingSeries,
  );
router
  .route("/:id/series-cancel")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    requireDispatcherAction("cancel", "/bookings"),
    validateRequest(BookingValidations.seriesCancelZodSchema),
    BookingController.cancelBookingSeries,
  );
router
  .route("/:id/series-times")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    requireDispatcherAction("edit", "/bookings"),
    validateRequest(BookingValidations.seriesTimesZodSchema),
    BookingController.updateBookingSeriesTimes,
  );
router
  .route("/:id/series-extend")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    requireDispatcherAction("create", "/bookings"),
    validateRequest(BookingValidations.seriesExtendZodSchema),
    BookingController.extendBookingSeries,
  );
// How a call to the rider went (audit trail only).
router
  .route("/:id/call-log")
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    requireDispatcherAction("edit", "/bookings"),
    validateRequest(BookingValidations.callLogZodSchema),
    BookingController.logRiderCall,
  );
// Will Call: the rider (or staff for them) asks for the return ride.
router
  .route("/:id/request-return")
  .post(
    auth(USER_ROLES.USER, USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    requireDispatcherAction("edit", "/bookings"),
    BookingController.requestWillCallReturn,
  );
router
  .route("/:id")
  .get(
    auth(
      USER_ROLES.DISPATCHER,
      USER_ROLES.DRIVER,
      USER_ROLES.SUPER_ADMIN,
      USER_ROLES.USER,
    ),
    checkDispatcherRoute("/bookings"),
    BookingController.getBookingById,
  )
  .patch(
    auth(
      USER_ROLES.DISPATCHER,
      USER_ROLES.DRIVER,
      USER_ROLES.SUPER_ADMIN,
      USER_ROLES.USER,
    ),
    // QA-17: edit, or only approve / assign / cancel / override.
    checkBookingUpdate,
    validateRequest(BookingValidations.updateBookingZodSchema),
    BookingController.updateBooking,
  );

// single rider booking history
router
  .route("/rider/:id")
  .get(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/riders"),
    BookingController.getSingleRiderBookingHistory,
  );

export const BookingRoutes = router;
