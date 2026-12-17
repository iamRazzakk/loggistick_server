import express from "express";
import { BookingController } from "./booking.controller";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { USER_ROLES } from "../../../enums/user";
import validateRequest from "../../middlewares/validateRequest";
import { BookingValidations } from "./booking.validation";

const router = express.Router();

router
  .route("/")
  // create booking API
  .post(
    auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN, USER_ROLES.USER),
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

// GET /api/v1/booking/history — table + map JSON
router
  .route("/history")
  .get(...tripHistoryAuth, BookingController.getTripHistory);

// GET /api/v1/booking/history/export-fields — exportable fields list for current role
router
  .route("/history/export-fields")
  .get(...tripHistoryAuth, BookingController.getTripHistoryExportFields);

// GET /api/v1/booking/history/export?type=excel|csv|pdf — file download
// POST /api/v1/booking/history/export — file download with JSON body
// GET /api/v1/booking/history/excel — same handler (legacy path)
router
  .route("/history/export")
  .get(...tripHistoryAuth, BookingController.getTripHistoryInExcel)
  .post(...tripHistoryAuth, BookingController.getTripHistoryInExcel);
router
  .route("/history/excel")
  .get(...tripHistoryAuth, BookingController.getTripHistoryInExcel)
  .post(...tripHistoryAuth, BookingController.getTripHistoryInExcel);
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
    checkDispatcherRoute("/bookings"),
    validateRequest(BookingValidations.bulkAssignZodSchema),
    BookingController.bulkAssignDrivers,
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
    checkDispatcherRoute("/bookings/fare-payment"),
    BookingController.calculateTotalTripPrice,
  );
// Will Call: the rider (or staff for them) asks for the return ride.
router
  .route("/:id/request-return")
  .post(
    auth(USER_ROLES.USER, USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN),
    checkDispatcherRoute("/bookings"),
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
    checkDispatcherRoute("/bookings"),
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
