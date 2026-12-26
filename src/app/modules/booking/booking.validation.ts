import { CALL_OUTCOMES } from "./booking.callLog";
import { z } from "zod";
import { checkValidID } from "../../../shared/checkValidID";
import { WEEKDAYS } from "./booking.constant";
import { BOOKING_STATUSES } from "./booking.constant";
import { PICKUP_ORDER_ERROR, pickupAppointmentError } from "../appApi";
import { MAX_SELECTED_ROUTE_MILES } from "./pricing/tripPricing";
import { normalizeAddressText } from "../../../util/addressText";
import { requiredError } from "../../../shared/zodRequired";

const TRIP_TYPES = ["one-way", "round-trip"] as const;

// QA-15: "400, 400 Southlake Blvd" (older apps) is saved as "400 Southlake Blvd".
const addressText = z.string().trim().max(300).transform(normalizeAddressText).optional();

/** GeoJSON [longitude, latitude] inside the real ranges (not address numbers). */
const inLngLatRange = (p: number[]) =>
  p.length !== 2 || (Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90);
const LNG_LAT_MESSAGE =
  "Location must be [longitude, latitude] (longitude -180..180, latitude -90..90). Pick the address from the suggestions.";

const dayText = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD");

const bookingBodySchema = z.object({
  userId: checkValidID("Valid userId is required").optional(),

  pickupLocation: z
    .array(z.number(), requiredError("Pickup location is required"))
    .length(2, { message: "Pickup location must be an array of 2 numbers" })
    .refine(inLngLatRange, { message: LNG_LAT_MESSAGE }),
  dropOffLocation: z
    .array(z.number(), requiredError("Drop off location is required"))
    .length(2, { message: "Drop off location must be an array of 2 numbers" })
    .refine(inLngLatRange, { message: LNG_LAT_MESSAGE }),
  stopAddress: z.array(z.number()).refine(inLngLatRange, { message: LNG_LAT_MESSAGE }).optional(),
  pickupAddress: addressText,
  dropOffAddress: addressText,
  stopAddressText: addressText,

  mobilityRequirements: checkValidID("Valid mobilityRequirements is required"),

  tripNote: z.string().optional(),
  internalPrivateNote: z.string().optional(),

  tripType: z.enum(TRIP_TYPES, requiredError("Trip type is required")),
  // Free text: each funding source defines its own trip reasons.
  tripReason: z
    .string(requiredError("Trip reason is required"))
    .trim()
    .min(1, "Trip reason is required")
    .max(100, "Trip reason must be 100 characters or fewer"),
  passengerSeats: z
    .number(requiredError("Passenger seats is required"))
    .int()
    .min(1, { message: "Passenger seats must be at least 1" }),

  payerSource: z.string().optional(),
  programContext: z.string().optional(),

  serviceDate: z.string(requiredError("Service date is required")),
  appointmentTime: z.string(requiredError("Appointment time is required")),
  pickupTime: z.string(requiredError("Pickup time is required")),
  // QA 2026-12-22 (D): was the pickup the suggestion or typed by staff?
  // Send pickupTimeSource, or the suggestion shown (server compares).
  pickupTimeSource: z.enum(["suggested", "manual"]).optional(),
  suggestedPickupTime: z.string().trim().max(20).optional(),
  // Minutes of the route picked on the map (late-pickup warning).
  routeDurationMinutes: z.number().positive().max(24 * 60).optional(),
  returnTime: z.string().optional(),
  returnDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Return date must be YYYY-MM-DD")
    .optional(),

  recurringBooking: z.boolean().optional().default(false),
  selectedDate: z.array(z.enum(WEEKDAYS)).optional(),
  endDate: z.string().optional(),
  // Days of a recurring booking without a trip (holidays).
  excludeDates: z.array(dayText).max(100).optional(),

  driverId: checkValidID("Valid driverId is required").optional(),

  // Why this driver despite a conflict (kept in the audit trail).
  assignOverrideReason: z.string().trim().max(500, "Reason must be 500 characters or fewer").optional(),

  bookingStatus: z.enum(BOOKING_STATUSES).optional().default("pending"),
  // Required by the service when bookingStatus is "no-show".
  noShowReason: z.string().trim().min(1).max(500).optional(),

  recurringBatchId: z.string().optional(),
  price: z.number().optional().default(0),
  countyId: checkValidID("Valid countyId is required").optional(),
  actualGpsMileage: z.number().min(0).optional(),
  // Driving miles of the route picked on the booking map (staff only).
  selectedRouteMiles: z
    .object({
      outbound: z.number().positive().max(MAX_SELECTED_ROUTE_MILES).optional(),
      return: z.number().positive().max(MAX_SELECTED_ROUTE_MILES).optional(),
    })
    .nullable()
    .optional(),
});

const bookingBodyRefine = (
  data: z.infer<typeof bookingBodySchema>,
  ctx: z.RefinementCtx,
) => {
  const timeError = pickupAppointmentError(
    data.pickupTime,
    data.appointmentTime,
  );
  if (timeError) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["pickupTime"],
      message: timeError,
    });
  }

  if (data.recurringBooking) {
    if (!data.selectedDate || data.selectedDate.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["selectedDate"],
        message: "Please select at least one recurring day",
      });
    }

    if (!data.endDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endDate"],
        message: "End date is required for recurring booking",
      });
    }
  }
};

const createBookingZodSchema = z.object({
  body: bookingBodySchema.superRefine(bookingBodyRefine),
});

// Trip timestamps staff can correct by hand ("" clears the value).
const tripTimestamp = z
  .string()
  .trim()
  .regex(
    /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?)?$/,
    "Use the format YYYY-MM-DD HH:mm:ss",
  )
  .optional();

/** Message for an edit that tries to empty a required field. */
export const cannotBeEmptyMessage = (label: string) =>
  `${label} is required and can't be empty.`;

/** Optional on an edit; "" / spaces / null (an attempt to clear it) is refused. */
const notClearable = (label: string) =>
  z
    .string({ error: cannotBeEmptyMessage(label) })
    .trim()
    .min(1, cannotBeEmptyMessage(label))
    .optional();

const updateBookingZodSchema = z.object({
  body: bookingBodySchema
    .partial()
    .extend({
      // Unassign: null (or "") takes the driver off the trip.
      driverId: z
        .union([checkValidID("Valid driverId is required"), z.literal(""), z.null()])
        .optional(),
      /** QA 2026-12-22: optional note on a cancel / no-show (System Logs). */
      note: z.string().trim().max(500, "Note must be 500 characters or fewer").optional(),
      /** Why staff assign despite a conflict / vehicle problem (audit trail). */
      assignOverrideReason: z.string().trim().max(500, "Reason must be 500 characters or fewer").optional(),
      driverArrivedAt: tripTimestamp,
      driverPicupAt: tripTimestamp,
      driverDropOffAt: tripTimestamp,
      /** Closed trip: an admin's reason for correcting it (audit trail). */
      correctionReason: z.string().trim().max(1000, "Reason must be 1000 characters or fewer").optional(),
      /** Why staff cancelled; goes into the trip audit trail only. */
      cancellationReason: z.string().trim().max(500).optional(),
      // QA 2026-12-22 (R3-5): a required field can be left out of an edit
      // (kept as it is) but not cleared with "" or null.
      serviceDate: notClearable("Service date"),
      appointmentTime: notClearable("Appointment time"),
      pickupTime: notClearable("Pickup time"),
    })
    .superRefine((data, ctx) => {
      if (!data.pickupTime || !data.appointmentTime) return;
      const timeError = pickupAppointmentError(
        data.pickupTime,
        data.appointmentTime,
      );
      // QA round 8: the order rule (pickup before appointment) is checked by
      // updateBookingInDB against the saved trip, so its 400 names the trip
      // number and also covers a request that sends only one of the times.
      if (!timeError || timeError === PICKUP_ORDER_ERROR) return;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pickupTime"],
        message: timeError,
      });
    }),
});

const bulkAssignZodSchema = z.object({
  body: z
    .object({
      bookingIds: z.array(z.string()).optional(),
      driverIds: z.array(z.string()).optional(),
      countyId: z.string().optional(),
      // The preview staff confirmed: nothing else is assigned.
      shown: z
        .array(z.object({ bookingId: z.string(), driverId: z.string() }))
        .max(2000)
        .optional(),
    })
    .optional()
    .default({}),
});

const seriesIds = z.array(checkValidID("Valid booking id is required")).min(1).max(750);

const seriesCancelZodSchema = z.object({
  body: z.object({
    scope: z.enum(["both", "future", "series"]),
    // The trips the dialog listed: nothing staff did not see is cancelled.
    bookingIds: seriesIds,
    bookingStatus: z.literal("cancelled"),
    cancellationReason: z.string().trim().min(1, "A reason is required").max(500),
    note: z.string().trim().max(500, "Note must be 500 characters or fewer").optional(),
  }),
});

const seriesTimesZodSchema = z.object({
  body: z
    .object({
      scope: z.enum(["future", "series"]),
      bookingIds: seriesIds,
      pickupTime: notClearable("Pickup time"),
      appointmentTime: notClearable("Appointment time"),
    })
    .refine((b) => b.pickupTime || b.appointmentTime, "Enter a new time"),
});

const seriesExtendZodSchema = z.object({
  body: z.object({ endDate: dayText, excludeDates: z.array(dayText).max(100).optional() }),
});

const callLogZodSchema = z.object({
  body: z.object({
    outcome: z.enum(CALL_OUTCOMES, { error: "Choose how the call went" }),
    note: z.string().trim().max(500, "Note must be 500 characters or fewer").optional(),
  }),
});

const countyReportCheckZodSchema = z.object({
  body: z.object({ columns: z.array(z.string().max(100)).max(100) }),
});

export const BookingValidations = {
  callLogZodSchema,
  countyReportCheckZodSchema,
  seriesCancelZodSchema,
  seriesTimesZodSchema,
  seriesExtendZodSchema,
  bulkAssignZodSchema,
  createBookingZodSchema,
  updateBookingZodSchema,
};
