/** Booking updates: status flow, fare re-pricing, no-show and co-pay. */
import {
  assertFundingSourceAllowed,
  assertRecordInScope,
  getDataScope,
} from "../../../helpers/dataScope";
import { Booking } from "./booking.model";
import { IBooking } from "./booking.interface";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../errors/ApiErrors";
import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import { format } from "date-fns";
import { User } from "../user";
import { USER_ROLES } from "../../../enums/user";
import { chargeCopayOnArrival, handlePayment } from "./booking.copay";
import { presentBookingForViewer } from "./booking.presenter";
import {
  applyServerFare,
  fareAfterChargeOutcome,
} from "./pricing/fareAdjustments";
import { getTripPrice } from "./pricing/tripQuote";
import { assertContractRulesBeforePrice } from "./booking.contractRules";
import { emitBookingStatus } from "./booking.events";
import {
  AUDITED_FIELDS,
  awaitingApproval,
  buildAuditEntry,
  describeUpdate,
  toAuditChanges,
  pushAudit,
  withMobilityNames,
} from "./booking.audit";
import { notifyDriverRemoved } from "./booking.assignNotify";
import {
  Audience,
  buildTripContext,
  tripDetailsUpdatedCopy,
  tripStatusCopy,
} from "./booking.notificationCopy";
import {
  LOCKED_FARE_FIELDS,
  NO_SHOW_FROM_STATUSES,
  STAFF,
} from "./booking.constant";
import { collectSystemLogChanges, SystemLogServices } from "../systemLog";
import { TripActivityServices } from "../tripActivity";
import { isDriverOnDuty } from "../driverduty";
import { assertAssignableDriver } from "./booking.driverEligibility";
import { County } from "../serviceAndTariff";
import {
  checkStepPosition,
  DEFAULT_GPS_TOLERANCE_M,
  DRIVER_STEPS,
  driverStepError,
  farFromPlaceMessage,
  SHORT_TRIP_FLAG_SECONDS,
} from "./booking.tripSequence";
import { WILL_CALL } from "./booking.roundTrip";
import { assertCanCompleteManually, fareOnManualComplete } from "./booking.manualComplete";
import { Payment } from "../payment";
import { requestedDetails, unsavedFields, unsavedWarning } from "./booking.unsavedFields";
import { clockToMinutes } from "../appApi";
import { formatTripNumber } from "../../../util/tripNumber";
import { businessToday, businessDateTimeToInstant, timeZoneOf } from "../../../util/businessTime";
import { coveredByNotify, noticeTripUpdated, recordInvalidDriverStep } from "./booking.notify";
import {
  ASSIGN_SEQ_INC,
  assignmentFields,
  AssignIssue,
  assignIssues,
  requireAssignReason,
  rescheduleConflict,
  driverChanges,
  MutationWarnings,
} from "./booking.assignment";
import {
  manualPickupWarning,
  pickupAfterAppointmentError,
  resolvePickupTimeSource,
} from "./booking.pickupTime";
import { cancelRules } from "./booking.cancelRules";
import { scheduleGpsMileage } from "./booking.gpsMileage";
import {
  assertCanSetCompleted,
  assertClosedTripEdit,
  changedTripFields,
  CLOSED_TRIP_STATUSES,
  FARE_AUDIT_FIELDS,
  isClosedTrip,
  isManualComplete,
} from "./booking.closedTrip";


/** Off-duty drivers can be assigned only to trips at least this far ahead. */
const OFF_DUTY_MIN_LEAD_MS = 2 * 60 * 60 * 1000;

const PRICING_INPUTS = [
  "pickupLocation",
  "dropOffLocation",
  "stopAddress",
  "tripType",
  "mobilityRequirements",
  "serviceDate",
  "actualGpsMileage",
  "countyId",
  "selectedRouteMiles",
] as const;

/**
 * Fields the funding-source rules depend on. Changing one on an existing
 * booking re-runs the rules (trip reason × inside/outside, stops, companions,
 * trip limits). Without this, an edit could turn a booking into e.g. a
 * Personal trip outside the county.
 */
const RULE_INPUTS = [
  "tripReason",
  "pickupLocation",
  "dropOffLocation",
  "stopAddress",
  "countyId",
  "serviceDate",
  "passengerSeats",
] as const;

const sameValue = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Changing one of these on an assigned trip notifies the driver. */
const TRIP_DETAIL_FIELDS = [
  "serviceDate",
  "pickupTime",
  "appointmentTime",
  "returnTime",
  "pickupLocation",
  "dropOffLocation",
  "stopAddress",
  "passengerSeats",
  "mobilityRequirements",
  "tripNote",
] as const;

const ROUTE_POINT_FIELDS = [
  "pickupLocation",
  "dropOffLocation",
  "stopAddress",
] as const;

const samePoint = (a: unknown, b: unknown) =>
  JSON.stringify(Array.isArray(a) && a.length ? a : null) ===
  JSON.stringify(Array.isArray(b) && b.length ? b : null);

/**
 * A map route belongs to the points it was picked for. When staff move
 * pickup, drop-off or the stop without picking a new route, the stored pick
 * is dropped so the trip is priced from the server's own mileage instead.
 */
const clearStaleRoutePick = (
  existing: IBooking,
  payload: Partial<IBooking>,
) => {
  if (payload.selectedRouteMiles !== undefined) return;
  if (!existing.selectedRouteMiles) return;
  const moved = ROUTE_POINT_FIELDS.some(
    (key) =>
      payload[key] !== undefined && !samePoint(payload[key], existing[key]),
  );
  if (moved) payload.selectedRouteMiles = null;
};

/**
 * No-show (PDF §41): driver arrived, passenger did not appear.
 * - Riders cannot mark it.
 * - A driver can only mark their own trip, and only after tapping "arrived".
 * - Staff (admin/dispatcher) can mark it without the arrival check.
 * - Only before pickup (assigned / confirmed / in-progress), and a reason is required.
 */
const assertCanMarkNoShow = (
  existing: IBooking,
  payload: Partial<IBooking>,
  user: JwtPayload,
) => {
  if (user.role === USER_ROLES.USER) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "Riders cannot mark a trip as no-show.",
    );
  }
  if (
    !(NO_SHOW_FROM_STATUSES as readonly string[]).includes(
      existing.bookingStatus,
    )
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `A ${existing.bookingStatus} trip cannot be marked as no-show.`,
    );
  }
  if (user.role === USER_ROLES.DRIVER) {
    if (String(existing.driverId) !== String(user.id)) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "You are not the driver of this trip.",
      );
    }
    if (!existing.driverArrivedAt) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Mark yourself as arrived before marking the passenger as no-show.",
      );
    }
  }
  if (!payload.noShowReason?.trim()) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "A reason is required to mark a trip as no-show.",
    );
  }
  // QA 23 Dec 2026: nobody can miss a pickup that has not come yet. Drivers
  // are already held to their GPS arrival above; an unreadable time (Will
  // Call) is not judged.
  if (STAFF.has(user.role)) {
    const minutes = clockToMinutes(String(payload.pickupTime ?? existing.pickupTime ?? ""));
    const pickupAt =
      minutes == null
        ? null
        : businessDateTimeToInstant(
            String(payload.serviceDate ?? existing.serviceDate ?? ""),
            minutes,
          );
    if (pickupAt != null && pickupAt > Date.now()) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "This trip can't be marked as no-show before its pickup time. Cancel it instead.",
      );
    }
  }
};

/**
 * QA 23 Dec 2026 (P0, D78-81): what "confirmed" means when staff send it for
 * a trip that has a driver. The driver app uses the same word for "arrived at
 * pickup", so LOGISS-970FF7 got an arrival time and a co-pay charge attempt
 * from a status dropdown.
 *
 *  - `markArrived: true`: staff record the arrival for the driver.
 *  - approving a trip that already has its driver: it stays "assigned".
 *  - assigned -> confirmed: back to Ready to Assign, so the driver comes off
 *    through the normal unassign path (vehicle, assignSeq, audit, notices).
 *  - en route -> confirmed: refused with what to do instead.
 */
const resolveStaffConfirmed = (
  existing: IBooking,
  payload: IBooking,
  markArrived: boolean,
) => {
  if (payload.bookingStatus !== "confirmed" || !existing.driverId) return;
  if (driverChanges(existing.driverId, payload.driverId)) return;
  if (markArrived) return;
  if (existing.bookingStatus === "assigned") {
    if (payload.isApproved === "approved" && existing.isApproved !== "approved") {
      payload.bookingStatus = "assigned" as IBooking["bookingStatus"];
      return;
    }
    if (payload.driverId === undefined) {
      payload.driverId = null as unknown as IBooking["driverId"];
      return;
    }
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "A trip with a driver stays Assigned. Remove the driver to move it back to Confirmed.",
    );
  }
  if (existing.bookingStatus === "in-progress") {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "The driver is already on the way. Remove the driver to move this trip back to Confirmed.",
    );
  }
};

const TRIP_TIMESTAMP_FIELDS = [
  "driverArrivedAt",
  "driverPicupAt",
  "driverDropOffAt",
] as const;

type TripTimestampField = (typeof TRIP_TIMESTAMP_FIELDS)[number];

// "2026-11-23 09:05" -> "2026-11-23 09:05:00"; "" stays "" (clears it).
const normalizeTripTimestamp = (value: unknown): string => {
  const v = String(value ?? "").trim();
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(v) ? `${v}:00` : v;
};

/**
 * What riders and drivers may change on their own trip. Everything else in
 * the body is dropped (the zod schema only validates, it does not strip), so
 * a rider could switch the funding source, rewrite the trip, set
 * `cancelledBy`, pick the cheaper no-show fee with `isNoShow`, or write
 * dispatch's private note.
 */
const NON_STAFF_FIELDS: Record<string, readonly string[]> = {
  [USER_ROLES.USER]: ["bookingStatus"],
  [USER_ROLES.DRIVER]: ["bookingStatus", "noShowReason"],
};

/** Status each non-staff role may set, and from which current statuses. */
const NON_STAFF_TRANSITIONS: Record<string, Record<string, readonly string[]>> = {
  [USER_ROLES.USER]: {
    // Before pickup only: cancelling a dropped-off trip used to replace the
    // co-pay with the (cheaper) cancellation fee.
    cancelled: ["pending", "assigned", "confirmed", "in-progress"],
    // "Pay now" after drop-off (handlePayment also requires trip-completed).
    completed: ["trip-completed"],
  },
  // One step at a time (QA-16): Arrived needs En route, Drop off needs
  // Picked up, so "Arrived -> Drop off" is refused. See booking.tripSequence.
  [USER_ROLES.DRIVER]: {
    ...DRIVER_STEPS,
    "no-show": [...NO_SHOW_FROM_STATUSES],
  },
};

const CLOSED_STATUSES: readonly string[] = CLOSED_TRIP_STATUSES;

const pickNonStaffPayload = (payload: IBooking, role: string) => {
  const allowed = NON_STAFF_FIELDS[role] ?? [];
  const source = payload as unknown as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of allowed) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return picked as unknown as IBooking;
};

const assertNonStaffTransition = (
  existing: IBooking,
  nextStatus: string | undefined,
  role: string,
) => {
  if (CLOSED_STATUSES.includes(existing.bookingStatus)) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      `This trip is ${existing.bookingStatus}. Contact dispatch to change it.`,
    );
  }
  if (nextStatus === undefined) return;
  const from = NON_STAFF_TRANSITIONS[role]?.[nextStatus];
  if (!from) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      `You can't set this trip to "${nextStatus}".`,
    );
  }
  if (!from.includes(existing.bookingStatus)) {
    const stepError =
      role === USER_ROLES.DRIVER &&
      driverStepError(existing.bookingStatus, nextStatus);
    // QA-14 N-52: repeated refused steps tell dispatch (refusal unchanged).
    if (stepError) recordInvalidDriverStep(existing, existing.driverId, stepError);
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      stepError ||
        `A ${existing.bookingStatus} trip can't be set to "${nextStatus}".`,
    );
  }
};

const loadBooking = async (id: string) => {
  try {
    return await Booking.findById(id);
  } catch (error) {
    if ((error as { name?: string })?.name === "CastError") {
      throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid booking id");
    }
    throw error;
  }
};

/**
 * Funding Source setting "Capture copay after a completed trip"
 * (QA 23 Dec 2026: it was saved but the card was still charged at arrival).
 * On: the card is charged at drop-off. Off or never set: at arrival, as before.
 */
const capturesCopayAfterTrip = async (countyId: unknown): Promise<boolean> => {
  if (!countyId) return false;
  const county = await County.findById(countyId)
    .select("captureCopayAfterCompletedTrip")
    .lean();
  return county?.captureCopayAfterCompletedTrip === true;
};

/**
 * Cancellation / no-show charges for a trip, before the charge outcome
 * (who pays) is applied. Used by the cancel itself and by the cancel preview
 * the dashboard shows before staff confirm (QA 2026-12-19).
 */
export const cancelCharges = async (
  existing: IBooking,
  opts: { chargeAsNoShow: boolean; organizationContribution?: number; passengerCoPay?: number },
) => {
  const chargeAsNoShow = opts.chargeAsNoShow;
  let freeCancel = false;
  let hoursBeforePickup: number | null = null;
  let freeWindowHours: number | null = null;
  // FS share only — do not fall back to totalPrice (that is org + copay).
  let fundingSourceCharge =
    opts.organizationContribution ??
    existing.organizationContribution ??
    0;
  let passengerCopay = opts.passengerCoPay ?? existing.passengerCoPay ?? 0;

  const countyId = (existing as IBooking & { countyId?: Types.ObjectId })
    .countyId;
  if (countyId) {
    const county = await County.findById(countyId)
      .select("cancellationNoShow timezone")
      .lean();
    const fees = county?.cancellationNoShow;
    if (fees) {
      if (chargeAsNoShow) {
        if (fees.noShowPassenger != null) {
          passengerCopay = fees.noShowPassenger;
        }
        if (fees.noShowFundingSource != null) {
          fundingSourceCharge = fees.noShowFundingSource;
        }
      } else {
        const windowHrs = fees.freeCancellationWindowHours ?? 2;
        // PREVIOUS IMPLEMENTATION: Date.parse(`${serviceDate}T${pickupTime}`)
        // was NaN for stored "10:30 AM" times (and server-zone for "HH:mm"),
        // so every cancel counted as late and got the late-cancel fee.
        const pickupMinutes = clockToMinutes(existing.pickupTime || "00:00");
        const pickupMs =
          pickupMinutes == null
            ? null
            : businessDateTimeToInstant(
                String(existing.serviceDate ?? ""),
                pickupMinutes,
                timeZoneOf(county),
              );
        const hoursBefore =
          pickupMs != null && Number.isFinite(pickupMs)
            ? (pickupMs - Date.now()) / (1000 * 60 * 60)
            : null;
        freeWindowHours = windowHrs;
        hoursBeforePickup = hoursBefore;
        freeCancel = hoursBefore != null && hoursBefore >= windowHrs;
        if (freeCancel) {
          passengerCopay = 0;
          fundingSourceCharge = 0;
        } else {
          if (fees.lateCancellationPassenger != null) {
            passengerCopay = fees.lateCancellationPassenger;
          }
          if (fees.lateCancellationFundingSource != null) {
            fundingSourceCharge = fees.lateCancellationFundingSource;
          }
        }
      }
    }
  }
  return { fundingSourceCharge, passengerCopay, freeCancel, hoursBeforePickup, freeWindowHours };
};

/**
 * QA 2026-12-19: what cancelling (or a no-show) would charge right now, for
 * the dashboard's cancel dialog. Same calculation as the cancel itself.
 */
export const getCancelPreviewFromDB = async (id: string, user: JwtPayload) => {
  const existing = await loadBooking(id);
  if (!existing) throw new ApiError(StatusCodes.NOT_FOUND, "Booking not found");
  assertRecordInScope(await getDataScope(user), existing.countyId, "Booking not found");

  const preview = async (chargeAsNoShow: boolean) => {
    const c = await cancelCharges(existing, { chargeAsNoShow });
    const outcome = chargeAsNoShow
      ? (existing.noShowOutcome ?? "both")
      : (existing.cancellationOutcome ?? "both");
    const fare = fareAfterChargeOutcome(c.fundingSourceCharge, c.passengerCopay, outcome);
    return {
      passengerCoPay: fare.passengerCoPay,
      organizationContribution: fare.organizationContribution,
      totalPrice: fare.totalPrice,
      freeCancel: c.freeCancel,
      hoursBeforePickup:
        c.hoursBeforePickup == null ? null : Math.round(c.hoursBeforePickup * 10) / 10,
      freeWindowHours: c.freeWindowHours,
    };
  };
  return {
    // QA 23 Dec 2026: what this cancel does NOT touch (older dashboards ignore it).
    related: await relatedOpenTrips(existing),
    cancel: await preview(false),
    noShow: await preview(true),
    // QA 2026-12-22: the Funding Source's rules in words, no-show separate.
    rules: await cancelRules(existing),
  };
};

/**
 * The other open leg of a round trip, and how many trips of the series from
 * today on stay open (past days never closed are not "active", and the linked
 * leg has its own line).
 */
const relatedOpenTrips = async (existing: IBooking & { _id?: unknown }) => {
  const open = { $nin: [...CLOSED_TRIP_STATUSES] };
  const linked = existing.linkedLegId
    ? ((await Booking.findOne({ _id: existing.linkedLegId, bookingStatus: open })
        .select("_id legRole serviceDate pickupTime")
        .lean()) as {
        _id: unknown;
        legRole?: string;
        serviceDate?: string;
        pickupTime?: string;
      } | null)
    : null;
  const seriesOpenCount = existing.recurringBatchId
    ? await Booking.countDocuments({
        recurringBatchId: existing.recurringBatchId,
        _id: { $nin: [existing._id, ...(linked ? [linked._id] : [])] },
        serviceDate: { $gte: businessToday() },
        bookingStatus: open,
      })
    : 0;
  return {
    linkedLeg: linked
      ? {
          tripNumber: formatTripNumber(linked._id),
          legRole: linked.legRole ?? null,
          serviceDate: linked.serviceDate ?? null,
          pickupTime: linked.pickupTime ?? null,
        }
      : null,
    seriesOpenCount,
  };
};

/**
 * QA 23 Dec 2026: the warnings an assignment would give, before it is saved,
 * so the confirm dialog can show them. Reads only.
 */
export const getAssignCheckFromDB = async (id: string, driverId: string, user: JwtPayload) => {
  const existing = await loadBooking(id);
  if (!existing) throw new ApiError(StatusCodes.NOT_FOUND, "Booking not found");
  assertRecordInScope(await getDataScope(user), existing.countyId, "Booking not found");
  await assertAssignableDriver(driverId);
  const issues = await assignIssues({
    bookingId: existing._id,
    driverId,
    serviceDate: existing.serviceDate,
    pickupTime: existing.pickupTime,
    onDuty: await isDriverOnDuty(String(driverId)),
    mobilityRequirements: existing.mobilityRequirements,
  });
  return {
    warnings: issues.map((i) => i.text),
    /** True = the assign is refused without `assignOverrideReason`. */
    needsReason: issues.some((i) => i.needsReason),
  };
};

/**
 * Request-only fields (never saved as sent): the pickup-time hints and the
 * optional cancel / no-show note, and the reason for correcting a closed
 * trip. Taken off the payload before anything else.
 */
const takeRequestExtras = (payload: IBooking) => {
  const body = payload as unknown as Record<string, unknown>;
  const extras = {
    pickupTimeSource: body.pickupTimeSource,
    suggestedPickupTime: body.suggestedPickupTime,
    routeDurationMinutes: body.routeDurationMinutes,
    note: typeof body.note === "string" ? body.note.trim().slice(0, 500) : "",
    correctionReason: body.correctionReason,
    markArrived: body.markArrived === true,
    assignOverrideReason:
      typeof body.assignOverrideReason === "string"
        ? body.assignOverrideReason.trim().slice(0, 500)
        : "",
  };
  for (const key of [
    "markArrived",
    "assignOverrideReason",
    "pickupTimeSource",
    "suggestedPickupTime",
    "routeDurationMinutes",
    "note",
    "correctionReason",
  ]) {
    delete body[key];
  }
  // Unassign: the dashboard sends driverId null (or "").
  if (body.driverId === "") body.driverId = null;
  return extras;
};

/** Audit summary of an admin correction on a closed trip. */
const correctionSummary = (summary: string, correction: { reason?: string } | null) =>
  correction ? `Closed trip corrected by an administrator: ${summary}` : summary;

/** The date or the pickup clock time really changes ("10:00" = "10:00 AM"). */
const pickupMoved = (
  existing: { serviceDate?: string; pickupTime?: string },
  payload: { serviceDate?: string; pickupTime?: string },
): boolean => {
  const clock = (v?: string) => clockToMinutes(String(v ?? "")) ?? v;
  return (
    (payload.serviceDate !== undefined && payload.serviceDate !== existing.serviceDate) ||
    (payload.pickupTime !== undefined && clock(payload.pickupTime) !== clock(existing.pickupTime))
  );
};

export const updateBookingInDB = async (
  id: string,
  payload: IBooking,
  user: JwtPayload,
  /** QA 2026-12-22: filled with plain-sentence warnings for the response. */
  warnings: MutationWarnings = [],
  /** QA round 8 (P0): requested trip details that were not saved. */
  report: { ignoredFields?: string[] } = {},
) => {
  const requestExtras = takeRequestExtras(payload);
  const existing = await loadBooking(id);
  if (!existing) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Booking not found");
  }
  // QA-17: staff limited to some Funding Sources can't touch other trips
  // (404, like a missing one) or move a trip to a Funding Source outside theirs.
  const scope = await getDataScope(user);
  assertRecordInScope(scope, existing.countyId, "Booking not found");
  if (scope && (payload as { countyId?: unknown }).countyId !== undefined) {
    assertFundingSourceAllowed(scope, (payload as { countyId?: unknown }).countyId);
  }

  // Riders/drivers may only update their own trip, only the fields above, and
  // only along their allowed status steps.
  if (!STAFF.has(user.role)) {
    const ownerField = user.role === USER_ROLES.DRIVER ? "driverId" : "userId";
    if (String(existing[ownerField] ?? "") !== String(user.id)) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "You can only update your own booking",
      );
    }
    // A no-show is closed: only staff may change it afterwards.
    if (existing.bookingStatus === "no-show") {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "This trip is marked as no-show. Contact dispatch to change it.",
      );
    }
    payload = pickNonStaffPayload(payload, user.role);
    // A repeated tap / offline replay of the step the trip is already at:
    // nothing changes and nothing is sent or charged again.
    if (
      user.role === USER_ROLES.DRIVER &&
      payload.bookingStatus !== undefined &&
      payload.bookingStatus === existing.bookingStatus &&
      DRIVER_STEPS[payload.bookingStatus]
    ) {
      return presentBookingForViewer(existing.toObject(), user.role);
    }
    assertNonStaffTransition(existing, payload.bookingStatus, user.role);
  }

  // QA round 8 (P0): what staff asked to change, checked against the saved trip.
  const requested = STAFF.has(user.role)
    ? requestedDetails(payload as unknown as Record<string, unknown>)
    : {};

  // QA 23 Dec retest: "Complete manually" (cancelled / no-show -> completed).
  // A declined or already completed trip can't be completed (400),
  // whoever asks.
  if (STAFF.has(user.role)) assertCanSetCompleted(existing, payload);

  // Client decision 23 Dec 2026: on a closed trip a dispatcher edits notes
  // only; an admin corrects other fields with a reason (audited below).
  const closedEdit = STAFF.has(user.role)
    ? assertClosedTripEdit(
        existing.toObject() as unknown as Record<string, unknown>,
        payload as unknown as Record<string, unknown>,
        user.role,
        requestExtras.correctionReason,
      )
    : null;
  const correction = closedEdit?.correction ? closedEdit : null;
  // QA 23 Dec 2026 round 7 (P0): a closed trip's fare is final. An edit of a
  // cancelled / no-show / declined / completed trip never re-prices it and
  // never re-runs the cancel / no-show charge: copay, payer charge, total,
  // payment status and a late-cancel fee stay as they are.
  // PREVIOUS BEHAVIOUR: the dashboard sends serviceDate with a pickup-time
  // change, `shouldReprice` fired on its presence and the normal contract
  // price replaced the $0 / fee outcome (86819E, 29BA43: $0 -> $10 Pending).
  // ("Complete manually" is handled by booking.manualComplete.ts: the saved quote comes back, no charge.)
  const fareFrozen = isClosedTrip(existing);
  // Closed trip: re-sending the status it already has (a full form) is not a
  // cancel / no-show / completion again (no new charge, no new stamp).
  const resentClosedStatus =
    fareFrozen &&
    payload.bookingStatus !== undefined &&
    payload.bookingStatus === existing.bookingStatus;
  if (resentClosedStatus) delete (payload as Partial<IBooking>).bookingStatus;
  // "Complete manually": cancelled / no-show -> completed, see below.
  const manualComplete = STAFF.has(user.role) && isManualComplete(existing, payload);
  if (manualComplete) assertCanCompleteManually(existing, payload);

  // Arrived / Drop off: the driver's fresh GPS must be at the place. No fresh
  // GPS does not block (flagged for review below); dispatch can correct.
  const reviewFlags: string[] = [];
  const gpsFlags: string[] = [];
  if (user.role === USER_ROLES.DRIVER && payload.bookingStatus) {
    let tolerance = DEFAULT_GPS_TOLERANCE_M;
    if (existing.countyId) {
      const county = (await County.findById(existing.countyId)
        .select("programRules.gpsArrivalToleranceMeters")
        .lean()) as { programRules?: { gpsArrivalToleranceMeters?: number } } | null;
      tolerance = county?.programRules?.gpsArrivalToleranceMeters || tolerance;
    }
    const position = checkStepPosition(existing, payload.bookingStatus, tolerance);
    if (position?.result === "far") {
      throw new ApiError(
        StatusCodes.CONFLICT,
        farFromPlaceMessage(payload.bookingStatus, position.meters),
      );
    }
    if (position?.result === "unknown" && position.why !== "no_target") {
      reviewFlags.push(
        `${payload.bookingStatus === "confirmed" ? "Arrived" : "Drop off"} marked without ${
          position.why === "stale_gps" ? "recent" : ""
        } GPS: location not verified`.replace("  ", " "),
      );
      gpsFlags.push(reviewFlags[reviewFlags.length - 1]);
    }
    if (payload.bookingStatus === "trip-completed" && existing.driverPicupAt) {
      const pickedUp = new Date(String(existing.driverPicupAt).replace(" ", "T")).getTime();
      const seconds = (Date.now() - pickedUp) / 1000;
      if (Number.isFinite(seconds) && seconds >= 0 && seconds < SHORT_TRIP_FLAG_SECONDS) {
        reviewFlags.push(
          `Dropped off ${Math.round(seconds)} s after pickup: unusually short trip, please review`,
        );
      }
    }
  }

  // Round-trip legs: the link and Will Call state are the server's. A leg is
  // one trip, so it can't be turned back into a round trip by an edit.
  for (const key of [
    "reservationId",
    "legRole",
    "linkedLegId",
    "willCall",
    "willCallStatus",
    "willCallRequestedAt",
    "willCallActivatedAt",
    "returnDate",
  ] as const) {
    delete (payload as Partial<IBooking>)[key];
  }
  if (existing.legRole) {
    delete (payload as Partial<IBooking>).tripType;
    delete payload.returnTime;
  }
  // A return leg has no appointment: the field follows its pickup time.
  if (existing.legRole === "return") {
    delete (payload as Partial<IBooking>).appointmentTime;
    if (payload.pickupTime) payload.appointmentTime = payload.pickupTime;
  }
  // Same rule as a new booking (QA round 8): pickup before the appointment,
  // on open trips and closed-trip corrections alike (400, trip number).
  const pickupOrderError = pickupAfterAppointmentError(existing, payload);
  if (pickupOrderError) throw new ApiError(StatusCodes.BAD_REQUEST, pickupOrderError);
  // Will Call: dispatch activates the return by giving it a pickup time
  // (rider asked in the app, or called in). Until then no driver.
  if (existing.willCall && existing.willCallStatus !== "activated") {
    const activating =
      STAFF.has(user.role) &&
      typeof payload.pickupTime === "string" &&
      payload.pickupTime !== WILL_CALL &&
      clockToMinutes(payload.pickupTime) != null;
    if (activating) {
      (payload as Partial<IBooking>).willCallStatus = "activated";
      (payload as Partial<IBooking>).willCallActivatedAt = new Date();
    } else if (payload.driverId) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "This Will Call return isn't active yet. Set its pickup time to activate it, then assign a driver.",
      );
    }
  }

  // QA 24 Dec 2026: giving a driver to a trip in Pending Review approved it on
  // the way. Approving is its own decision; only a request that says so may do both.
  if (
    payload.driverId &&
    awaitingApproval(existing) &&
    payload.isApproved !== "approved" &&
    !isManualComplete(existing, payload)
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "This trip is still in Pending Review. Approve it first, then assign a driver.",
    );
  }

  // Only staff can (re)assign a driver, so only staff reach the duty lookup.
  let assignedOnDuty = true;
  if (payload.driverId) {
    await assertAssignableDriver(payload.driverId);
    const driverId = String(payload.driverId);
    // QA 2026-12-19: dispatch plans trips ahead, so an off-duty driver may be
    // assigned (the dashboard warns). Still refused when the driver can't go
    // on duty (expired required document) or the pickup is too soon for an
    // off-duty driver to see it.
    const onDuty = await isDriverOnDuty(driverId);
    assignedOnDuty = onDuty;
    if (!onDuty) {
      const { expiredDocumentDutyBlock } = await import("../driverDocuments");
      if (await expiredDocumentDutyBlock(driverId)) {
        throw new ApiError(
          StatusCodes.BAD_REQUEST,
          "This driver has an expired required document and can't take trips until a new one is approved.",
        );
      }
      const serviceDate = String(payload.serviceDate ?? existing.serviceDate ?? "");
      const pickupMin = clockToMinutes(String(payload.pickupTime ?? existing.pickupTime ?? ""));
      const pickupAt =
        pickupMin == null ? null : businessDateTimeToInstant(serviceDate, pickupMin);
      // A manual completion records a trip that already happened.
      if (
        !manualComplete &&
        pickupAt != null &&
        Number.isFinite(pickupAt) &&
        pickupAt - Date.now() < OFF_DUTY_MIN_LEAD_MS
      ) {
        throw new ApiError(
          StatusCodes.BAD_REQUEST,
          "This driver is off duty and the pickup is less than 2 hours away. Assign a driver who is on duty.",
        );
      }
    }
  }

  for (const key of LOCKED_FARE_FIELDS) {
    delete payload[key];
  }

  // QA 2026-12-22 (C): a new driver (or none) brings their vehicle (or none),
  // and every assign / unassign / reassign counts up assignSeq.
  delete (payload as Partial<IBooking>).vehicleId;
  delete (payload as Partial<IBooking>).vehicle;
  delete (payload as Partial<IBooking>).assignSeq;
  delete (payload as Partial<IBooking>).pickupTimeSource;
  // QA 12/22 round 5 #8 (product decision): moving a trip back to Pending
  // Review takes its driver off, through the normal unassign path below
  // (vehicle cleared, assignSeq +1, audit, one "trip.driver_removed" notice).
  // PREVIOUS BEHAVIOUR: the driver stayed on the trip.
  if (
    STAFF.has(user.role) &&
    payload.bookingStatus === "pending" &&
    existing.bookingStatus !== "pending" &&
    existing.driverId &&
    payload.driverId === undefined
  ) {
    payload.driverId = null as unknown as IBooking["driverId"];
  }
  // QA 23 Dec 2026 (P0, D78-81): "confirmed" from staff is an administrative
  // status, never a driver arrival. See resolveStaffConfirmed.
  if (STAFF.has(user.role)) {
    resolveStaffConfirmed(existing, payload, requestExtras.markArrived);
  }
  const driverChanging =
    STAFF.has(user.role) && driverChanges(existing.driverId, payload.driverId);
  if (driverChanging) {
    Object.assign(payload, await assignmentFields(payload.driverId));
    // The arrival belonged to the driver who was on the trip (kept in the
    // audit trail). A time staff typed in this same request wins.
    if (
      existing.driverArrivedAt &&
      payload.driverArrivedAt === undefined &&
      ["assigned", "in-progress", "confirmed"].includes(existing.bookingStatus)
    ) {
      payload.driverArrivedAt = "";
    }
    // Unassigned: an "assigned" trip goes back to waiting for a driver.
    if (!payload.driverId && payload.bookingStatus === undefined && existing.bookingStatus === "assigned") {
      payload.bookingStatus = "confirmed" as IBooking["bookingStatus"];
    }
  }

  // QA 2026-12-22 (D): staff-typed pickup times are kept on route changes.
  if (
    STAFF.has(user.role) &&
    existing.legRole !== "return" &&
    (payload.pickupTime !== undefined || requestExtras.pickupTimeSource !== undefined)
  ) {
    payload.pickupTimeSource = resolvePickupTimeSource({
      pickupTimeSource: requestExtras.pickupTimeSource,
      suggestedPickupTime: requestExtras.suggestedPickupTime,
      pickupTime: payload.pickupTime,
      current: existing.pickupTimeSource,
    });
  }

  // Arrived / pickup / drop-off times are normally stamped by the server when
  // the status changes. Staff may also correct them by hand; riders and
  // drivers may not set them directly.
  const manualTimes: Partial<Record<TripTimestampField, string>> = {};
  for (const field of TRIP_TIMESTAMP_FIELDS) {
    if (payload[field] === undefined) continue;
    if (STAFF.has(user.role))
      manualTimes[field] = normalizeTripTimestamp(payload[field]);
    delete payload[field];
  }

  const now = format(new Date(), "yyyy-MM-dd HH:mm:ss");
  // "confirmed" means two things: dispatch approved the booking (or a staff
  // edit sent the status the trip already has), or the driver arrived at the
  // pickup. Only an arrival is stamped (and charges the co-pay, see below):
  // the trip has a driver and was assigned / en route. An approve, a plain
  // edit or unassign + "confirmed" is not an arrival (QA 2026-12-22 R3-7:
  // approving a trip used to write a "Driver Arrived" time).
  // QA 23 Dec 2026 (P0): only the driver's own step, or staff who say so
  // (markArrived), is an arrival; a staff status edit is not.
  const isDriverArrival =
    (user.role === USER_ROLES.DRIVER || requestExtras.markArrived) &&
    payload.bookingStatus === "confirmed" &&
    !driverChanging &&
    Boolean(existing.driverId) &&
    ["assigned", "in-progress"].includes(existing.bookingStatus);
  if (isDriverArrival) {
    payload.driverArrivedAt = now;
  }
  if (payload.bookingStatus === "trip-started") {
    payload.driverPicupAt = now;
  }
  if (payload.bookingStatus === "trip-completed") {
    payload.driverDropOffAt = now;
  }
  Object.assign(payload, manualTimes);
  if (manualComplete) {
    // The trip happened: it gets a drop-off time (kept if it has one).
    if (!payload.driverDropOffAt && !existing.driverDropOffAt) payload.driverDropOffAt = now;
    // Places sent as they are saved are not a route change (no re-price).
    for (const key of PRICING_INPUTS) {
      if (
        payload[key] !== undefined &&
        !changedTripFields(existing.toObject() as unknown as Record<string, unknown>, {
          [key]: payload[key],
        }).length
      ) {
        delete payload[key];
      }
    }
  }

  // Server-set audit fields; clients may only send noShowReason.
  delete (payload as Partial<IBooking>).ruleOverrides;
  delete (payload as Partial<IBooking>).auditTrail;
  delete (payload as Partial<IBooking>).copayHold;
  delete (payload as Partial<IBooking>).gpsMileageNote;
  // Server-kept record of the quote (set on cancel / no-show below).
  delete (payload as Partial<IBooking>).originalQuote;
  delete (payload as Partial<IBooking>).bookingChannel;
  delete payload.noShowAt;
  delete payload.noShowBy;
  delete (payload as Partial<IBooking>).cancelledBy;

  // Cancel and decline are separate. Only a trip still waiting for approval
  // can be declined (isApproved "rejected"). Older dashboards also sent
  // { isApproved: "rejected", bookingStatus: "cancelled" } to cancel an
  // approved trip, which stored "rejected" and logged "Is Approved:
  // approved -> rejected": that is a cancel, and the approval stays as it was.
  if (payload.isApproved === "rejected" && !awaitingApproval(existing)) {
    delete (payload as Partial<IBooking>).isApproved;
  }

  // Why it was cancelled / declined: kept on the trip (trip history, audit).
  {
    const reasonPayload = payload as Partial<IBooking>;
    const reason =
      typeof reasonPayload.cancellationReason === "string"
        ? reasonPayload.cancellationReason.trim()
        : "";
    if (
      (payload.bookingStatus ?? (resentClosedStatus ? existing.bookingStatus : undefined)) ===
        "cancelled" &&
      reason
    ) {
      reasonPayload.cancellationReason = reason;
    } else {
      delete reasonPayload.cancellationReason;
    }
  }

  // "Pending Review" is one state: bookingStatus "pending" AND isApproved
  // "pending". Staff moving a trip back to Pending Review (status dropdown)
  // only sent bookingStatus, so it kept isApproved "approved" and dropped out
  // of both the Pending queue and Ready to Assign. Put the approval back to
  // pending too, so approve re-checks the rules and decline is a real decline.
  if (
    STAFF.has(user.role) &&
    payload.bookingStatus === "pending" &&
    payload.isApproved === undefined &&
    existing.isApproved !== "pending"
  ) {
    payload.isApproved = "pending";
  }

  const isNoShow = payload.bookingStatus === "no-show";
  if (isNoShow) {
    assertCanMarkNoShow(existing, payload, user);
    payload.noShowReason = payload.noShowReason?.trim();
    payload.noShowAt = format(new Date(), "yyyy-MM-dd HH:mm:ss");
    payload.noShowBy = new Types.ObjectId(user.id);
  } else if (payload.bookingStatus !== undefined) {
    delete payload.noShowReason;
  }

  if (payload.bookingStatus === "completed" && !manualComplete) {
    // This path only runs payment, so save the drop-off time first.
    const dropOff =
      manualTimes.driverDropOffAt ?? (existing.driverDropOffAt || now);
    if (dropOff !== existing.driverDropOffAt) {
      await Booking.updateOne(
        { _id: id },
        { $set: { driverDropOffAt: dropOff } },
      );
    }
    const payment = await handlePayment(id);
    // Settled right away (saved card / nothing owed): tell both apps live.
    // A Stripe page payment is announced later by finalizePassengerCopay.
    if (payment.booking.paymentStatus === "paid") {
      await emitBookingStatus(
        payment.booking as never,
        undefined,
        user.id?.toString(),
      );
    }
    const paymentBooking = payment.booking as unknown as Record<
      string,
      unknown
    >;
    const changes = collectSystemLogChanges(
      existing.toObject() as unknown as Record<string, unknown>,
      paymentBooking,
      [
        "bookingStatus",
        "paymentStatus",
        "stripeCheckoutSessionId",
        ...(correction ? FARE_AUDIT_FIELDS : []),
      ],
    );
    await SystemLogServices.createSystemLogIntoDB({
      actor: user,
      action: "UPDATE",
      module: "booking",
      entityType: "Booking",
      entityId: id,
      description: `Updated booking ${id}`,
      changes,
    });
    {
      const { action, summary } = describeUpdate(
        existing.toObject() as unknown as Record<string, unknown>,
        paymentBooking,
      );
      await pushAudit(
        id,
        await buildAuditEntry(user, action, correctionSummary(summary, correction), {
          changes: toAuditChanges(
            changes,
            existing.toObject() as unknown as Record<string, unknown>,
            paymentBooking,
          ),
          reason: correction?.reason,
        }),
      );
    }
    // QA-14: completed -> rating request (N-91), trip timers.
    void noticeTripUpdated({
      before: existing.toObject(),
      after: payment.booking,
      actor: user,
      payload: payload as unknown as Record<string, unknown>,
    });
    return {
      checkoutUrl: payment.checkoutUrl,
      paymentStatus: payment.booking.paymentStatus,
    };
  }

  const extras = payload as IBooking & {
    countyId?: unknown;
    adminOverride?: boolean;
    adminOverrideReason?: string;
  };
  const existingRecord = existing.toObject() as unknown as Record<string, unknown>;
  const rulesChanged = RULE_INPUTS.some((key) => {
    const next = (extras as unknown as Record<string, unknown>)[key];
    if (next === undefined) return false;
    const before = existingRecord[key];
    // ObjectIds compare as strings.
    const norm = (v: unknown) =>
      v instanceof Types.ObjectId ? v.toString() : v;
    return !sameValue(norm(next), norm(before));
  });
  // Approving re-checks the contract (e.g. the passenger was suspended
  // or the source rules changed after the request came in).
  // Also when a trip leaves Pending Review by status alone (older trips that
  // were set back to pending kept isApproved "approved").
  const approving =
    (payload.isApproved === "approved" && existing.isApproved !== "approved") ||
    (existing.bookingStatus === "pending" &&
      (payload.bookingStatus === "confirmed" || payload.bookingStatus === "assigned"));
  let ruleOverride: { overridden: boolean; violations: string[] } | null = null;
  if (rulesChanged || approving) {
    const merged = { ...existingRecord, ...payload } as IBooking & {
      countyId?: unknown;
    };
    const stop = merged.stopAddress as unknown as number[] | undefined;
    // Minimum booking notice is a rule for NEW bookings; it is not
    // re-checked on edits (pickupTime left out), dispatch may edit same day.
    // (Riders can only change the status, never the pickup time.)
    ruleOverride = await assertContractRulesBeforePrice({
      pickup: merged.pickupLocation as [number, number],
      dropoff: merged.dropOffLocation as [number, number],
      stop: stop?.length ? (stop as [number, number]) : undefined,
      countyId: merged.countyId ? String(merged.countyId) : undefined,
      userId: merged.userId ? String(merged.userId) : undefined,
      serviceDate: merged.serviceDate,
      tripReason: merged.tripReason,
      passengerSeats: merged.passengerSeats,
      adminOverride: STAFF.has(user.role) ? extras.adminOverride : undefined,
      adminOverrideReason: STAFF.has(user.role)
        ? extras.adminOverrideReason
        : undefined,
      excludeBookingId: id,
    });
  }

  const shouldReprice =
    !fareFrozen && PRICING_INPUTS.some((key) => payload[key] !== undefined);
  if (shouldReprice) {
    clearStaleRoutePick(existing, payload);
    const merged = { ...existing.toObject(), ...payload };
    const actor = await User.findById(user.id).select("role");
    const riderId =
      actor?.role === USER_ROLES.USER ? user.id : String(merged.userId);
    const quote = await getTripPrice({
      pickup: merged.pickupLocation as [number, number],
      dropoff: merged.dropOffLocation as [number, number],
      stop: merged.stopAddress?.length
        ? (merged.stopAddress as [number, number])
        : undefined,
      countyId: (
        merged as IBooking & { countyId?: string }
      ).countyId?.toString(),
      userId: riderId,
      // A round-trip leg is priced as the one trip it is.
      tripType: merged.legRole ? "one-way" : merged.tripType,
      mobilityRequirements: merged.mobilityRequirements?.toString(),
      serviceDate: merged.serviceDate,
      actualGpsMileage: merged.actualGpsMileage,
      selectedRouteMiles: merged.selectedRouteMiles ?? undefined,
    });
    applyServerFare(payload, quote);
    if (
      existing.paymentStatus === "paid" &&
      payload.passengerCoPay === existing.passengerCoPay
    ) {
      payload.paymentStatus = "paid";
    }
  }

  /**
   * PREVIOUS IMPLEMENTATION
   * No-show was only `bookingStatus: "cancelled"` + `isNoShow: true`, so it was
   * saved as cancelled and could not be told apart in reports. That request
   * still works; `bookingStatus: "no-show"` now uses the same charge rules and
   * the funding source's noShow outcome.
   */
  if (!fareFrozen && (payload.bookingStatus === "cancelled" || isNoShow)) {
    // Old clients: "cancelled" + isNoShow/noShow flag means a no-show charge.
    const chargeAsNoShow =
      isNoShow ||
      Boolean(
        (payload as { isNoShow?: boolean }).isNoShow ??
        (payload as { noShow?: boolean }).noShow,
      );
    const outcome = chargeAsNoShow
      ? (existing.noShowOutcome ?? "both")
      : (payload.cancellationOutcome ?? existing.cancellationOutcome ?? "both");

    // QA 2026-12-19: one calculation for the cancel and its preview.
    const { fundingSourceCharge, passengerCopay } = await cancelCharges(existing, {
      chargeAsNoShow,
      organizationContribution: payload.organizationContribution,
      passengerCoPay: payload.passengerCoPay,
    });

    const adjusted = fareAfterChargeOutcome(
      fundingSourceCharge,
      passengerCopay,
      outcome,
    );
    // Stay "paid" only if the rider already paid at least this much; a $0
    // trip is "paid" with nothing collected, so a new fee is still owed.
    if (
      adjusted.passengerCoPay > 0 &&
      existing.paymentStatus === "paid" &&
      (existing.passengerCoPay ?? 0) >= adjusted.passengerCoPay
    ) {
      adjusted.paymentStatus = "paid";
    }
    // QA 2026-12-19: keep the quote (first time only) before the fare changes.
    if (!existing.originalQuote) {
      payload.originalQuote = {
        totalPrice: existing.totalPrice ?? 0,
        passengerCoPay: existing.passengerCoPay ?? 0,
        organizationContribution: existing.organizationContribution ?? 0,
        recordedAt: new Date(),
      };
    }
    Object.assign(payload, adjusted);
    if (!isNoShow) payload.cancelledBy = new Types.ObjectId(user.id);
  }

  // The trip was driven after all: its saved quote replaces the $0 / fee.
  if (manualComplete) {
    const payment = await Payment.findOne({ bookingId: id, paymentStatus: "paid" })
      .select("price")
      .lean();
    const restored = fareOnManualComplete(existing, payment?.price ?? 0);
    Object.assign(payload, restored.fare);
    if (restored.warning) warnings.push(restored.warning);
  }

  // Driver taps "I've Arrived" (isDriverArrival above): the passenger co-pay
  // is charged now instead of at "Pay now".

  // Drop-off: a trip whose co-pay is already settled is closed right away.
  // If it is still unpaid, it stays "trip-completed" so the rider can pay.
  if (
    payload.bookingStatus === "trip-completed" &&
    existing.paymentStatus === "paid"
  ) {
    payload.bookingStatus = "completed";
  }

  // A conflict is an explicit choice: refused until staff say why (audited
  // below). "Complete manually" records a trip that already happened.
  let assignProblems: AssignIssue[] = [];
  if (driverChanging && payload.driverId) {
    assignProblems = await assignIssues({
      bookingId: existing._id,
      driverId: payload.driverId,
      serviceDate: payload.serviceDate ?? existing.serviceDate,
      pickupTime: payload.pickupTime ?? existing.pickupTime,
      onDuty: assignedOnDuty,
      mobilityRequirements: payload.mobilityRequirements ?? existing.mobilityRequirements,
    });
    if (!manualComplete) requireAssignReason(assignProblems, requestExtras.assignOverrideReason);
  }
  // Same rule when staff move the trip of the driver who is already on it.
  const moveConflict =
    STAFF.has(user.role) &&
    !driverChanging &&
    existing.driverId &&
    !isClosedTrip(existing) &&
    !["pending", "cancelled", "no-show", "completed"].includes(payload.bookingStatus ?? "") &&
    pickupMoved(existing, payload)
      ? await rescheduleConflict({
          bookingId: existing._id,
          driverId: existing.driverId,
          serviceDate: payload.serviceDate ?? existing.serviceDate,
          pickupTime: payload.pickupTime ?? existing.pickupTime,
        })
      : null;
  if (moveConflict && !requestExtras.assignOverrideReason) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      `${moveConflict} Enter a reason to save anyway.`,
    );
  }
  const overriding =
    ((driverChanging && Boolean(payload.driverId)) || Boolean(moveConflict)) &&
    Boolean(requestExtras.assignOverrideReason);
  const overriddenProblems = !overriding
    ? []
    : moveConflict
      ? [moveConflict]
      : assignProblems.filter((i) => i.needsReason).map((i) => i.text);

  // Write only if nobody changed the status since we read it (driver
  // completing while the rider cancels, two dispatchers assigning…). The
  // checks above were made against `existing`; a lost update would bypass them.
  let booking = await Booking.findOneAndUpdate(
    { _id: id, bookingStatus: existing.bookingStatus },
    driverChanging ? { ...payload, ...ASSIGN_SEQ_INC } : payload,
    { returnDocument: "after", runValidators: true },
  );
  if (!booking) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      "This trip was just changed by someone else. Reload it and try again.",
    );
  }
  if (ruleOverride?.overridden) {
    await Booking.updateOne(
      { _id: id },
      {
        $push: {
          ruleOverrides: {
            at: new Date(),
            by: new Types.ObjectId(user.id),
            role: user.role,
            action: "edit",
            reason: extras.adminOverrideReason?.trim(),
            violations: ruleOverride.violations,
          },
        },
      },
    );
  }
  // Arrival or drop-off, never both: the Funding Source says which one.
  const droppedOff =
    payload.bookingStatus === "trip-completed" && existing.bookingStatus !== "trip-completed";
  if (
    (isDriverArrival || droppedOff) &&
    booking.paymentStatus !== "paid" &&
    (await capturesCopayAfterTrip(booking.countyId)) === droppedOff
  ) {
    await chargeCopayOnArrival(id);
    booking = (await Booking.findById(id)) ?? booking;
  }
  const changes = collectSystemLogChanges(
    existing.toObject() as unknown as Record<string, unknown>,
    booking.toObject() as unknown as Record<string, unknown>,
    Object.keys(payload),
  );
  // QA 2026-12-22 (F): optional staff note on a cancel / no-show, and
  // (24 Dec) on "Complete manually": the dialog asked for it, nothing kept it.
  const closingNote =
    requestExtras.note &&
    (manualComplete ||
      booking.bookingStatus === "cancelled" ||
      booking.bookingStatus === "no-show") &&
    booking.bookingStatus !== existing.bookingStatus
      ? requestExtras.note
      : undefined;
  await SystemLogServices.createSystemLogIntoDB({
    actor: user,
    action: "UPDATE",
    module: "booking",
    entityType: "Booking",
    entityId: booking._id.toString(),
    description: `Updated booking ${booking._id.toString()}${closingNote ? `. Note: ${closingNote}` : ""}${
      correction ? `. Correction reason: ${correction.reason}` : ""
    }`,
    changes,
    ...(closingNote || correction || overriding
      ? {
          metadata: {
            ...(closingNote ? { note: closingNote } : {}),
            ...(correction ? { correctionReason: correction.reason } : {}),
            ...(overriding
              ? {
                  assignOverrideReason: requestExtras.assignOverrideReason,
                  overridden: overriddenProblems,
                }
              : {}),
          },
        }
      : {}),
  });
  // Trip audit trail: who did what, from which app, and what changed.
  {
    const before = existing.toObject() as unknown as Record<string, unknown>;
    const after = booking.toObject() as unknown as Record<string, unknown>;
    // A correction lists every field it changed, not only the usual ones.
    // QA round 8 (P1): any edit that changes the copay / payer charge / total
    // lists each one old -> new (round 7 did this for corrections only).
    const auditFields = [
      ...new Set<string>([
        ...AUDITED_FIELDS,
        ...(correction ? correction.fields : []),
        ...FARE_AUDIT_FIELDS,
      ]),
    ];
    const auditChanges = await withMobilityNames(
      toAuditChanges(collectSystemLogChanges(before, after, auditFields), before, after),
    );
    const newDriver =
      after.driverId && String(after.driverId) !== String(before.driverId ?? "")
        ? ((await User.findById(String(after.driverId)).select("firstName lastName").lean()) as
            | { firstName?: string; lastName?: string }
            | null)
        : null;
    const { action, summary } = describeUpdate(before, after, {
      isDriverArrival,
      driverName: newDriver
        ? [newDriver.firstName, newDriver.lastName].filter(Boolean).join(" ")
        : undefined,
    });
    const extras = payload as Record<string, unknown>;
    const reason = [
      correction?.reason,
      overriding ? requestExtras.assignOverrideReason : undefined,
      extras.adminOverrideReason,
      extras.noShowReason,
      extras.cancellationReason,
      extras.reason,
    ].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    if (auditChanges.length || action !== "edited" || correction) {
      await pushAudit(
        booking._id.toString(),
        await buildAuditEntry(user, action, correctionSummary(summary, correction), {
          changes: auditChanges,
          reason,
          note:
            closingNote ??
            (overriddenProblems.length ? `${moveConflict ? "Time changed" : "Assigned"} anyway: ${overriddenProblems.join(" ")}` : undefined),
        }),
      );
    }
    for (const flag of reviewFlags) {
      await pushAudit(booking._id.toString(), await buildAuditEntry(user, "review_flag", flag));
    }
  }
  // QA round 8 (P0): a requested detail that was not saved is never silent.
  {
    const ignored = unsavedFields(
      requested,
      booking.toObject() as unknown as Record<string, unknown>,
    );
    if (ignored.length) {
      report.ignoredFields = ignored;
      const sentence = unsavedWarning(ignored);
      if (sentence) warnings.push(sentence);
    }
  }
  // QA 2026-12-22: warnings for the one toast (never block the save).
  if (driverChanging && booking.driverId) {
    warnings.push(...assignProblems.map((i) => i.text));
  }
  if (moveConflict) warnings.push(moveConflict);
  if (
    STAFF.has(user.role) &&
    booking.pickupTimeSource === "manual" &&
    !CLOSED_STATUSES.includes(booking.bookingStatus) &&
    ["pickupTime", "appointmentTime", "serviceDate", ...ROUTE_POINT_FIELDS].some(
      (key) => (payload as unknown as Record<string, unknown>)[key] !== undefined,
    )
  ) {
    const late = await manualPickupWarning(
      booking.toObject(),
      requestExtras.routeDurationMinutes,
    );
    if (late) warnings.push(late);
  }

  // The driven miles are read from the GPS track once the phone has sent it.
  if (
    booking.driverId &&
    booking.driverPicupAt &&
    booking.driverDropOffAt &&
    (booking.driverPicupAt !== existing.driverPicupAt ||
      booking.driverDropOffAt !== existing.driverDropOffAt)
  ) {
    await scheduleGpsMileage(id);
  }

  // Dashboard "Recent Activity": on the way / arrived / onboard / dropped off.
  await TripActivityServices.recordTripActivity({
    before: existing,
    after: booking.toObject(),
    isDriverArrival,
    actor: user,
  });
  const actorId = user.id?.toString();
  const riderId = booking.userId?.toString();
  const driverId = booking.driverId?.toString();
  const previousDriverId = existing.driverId?.toString();

  const approvalChanged = booking.isApproved !== existing.isApproved;
  const statusChanged =
    booking.bookingStatus !== existing.bookingStatus || approvalChanged;
  const paymentChanged = booking.paymentStatus !== existing.paymentStatus;
  // A new driver on the trip (first assignment or reassignment).
  const driverChanged = Boolean(driverId) && driverId !== previousDriverId;

  // "confirmed" means two things: dispatch approved the booking, or the
  // driver arrived. Only a real arrival may say "driver has arrived".
  const statusKey = isNoShow
    ? "no-show"
    : approvalChanged && booking.isApproved === "approved"
      ? "approved"
      : approvalChanged && booking.isApproved === "rejected" && awaitingApproval(existing)
        ? "rejected"
        : booking.bookingStatus === "confirmed" && !isDriverArrival
          ? "approved"
          : booking.bookingStatus;

  // Text is built from this trip's data (trip #, date, time, names), and the
  // rider and the driver each get their own wording.
  const ctx = await buildTripContext(booking.toObject());
  const copyFor = (audience: Audience) =>
    statusChanged
      ? tripStatusCopy(statusKey, audience, ctx)
      : tripDetailsUpdatedCopy(audience, ctx);
  // A new driver on the trip: both get "assigned" wording (with the new
  // driver's name for the rider), even when the status stays "assigned".
  const riderCopy =
    driverChanged && !statusChanged
      ? tripStatusCopy("assigned", "rider", ctx)
      : copyFor("rider");
  const driverCopy =
    driverChanged && !statusChanged
      ? tripStatusCopy("assigned", "driver", ctx)
      : copyFor("driver");

  // Trip details a driver works from (time, place, seats, notes). Staff
  // changing them on an assigned trip = "trip modified" for the driver.
  const detailsChanged =
    !statusChanged &&
    !driverChanged &&
    TRIP_DETAIL_FIELDS.some(
      (key) =>
        payload[key] !== undefined &&
        !sameValue(
          (existing.toObject() as unknown as Record<string, unknown>)[key],
          (booking!.toObject() as unknown as Record<string, unknown>)[key],
        ),
    );

  // Live update for the rider's and driver's apps (screens reload). The
  // notice itself (list entry + push) comes from noticeTripUpdated below for
  // every change the Notification Management catalog covers (QA-14: one
  // notice per person); other changes keep this notice. The dispatch
  // dashboard hears about a rider's cancel from the catalog too.
  if (statusChanged || paymentChanged || driverChanged || detailsChanged) {
    await emitBookingStatus(
      booking.toObject(),
      { rider: riderCopy, driver: driverCopy },
      actorId,
      {
        coveredByNotify: coveredByNotify({
          before: existing.toObject(),
          after: booking.toObject(),
          actor: user,
          isDriverArrival,
          isNoShow,
        }),
      },
    );
  }
  // The driver who was taken off the trip (reassigned or unassigned): live
  // event only, notify("trip.driver_removed") sends the notice.
  if (
    previousDriverId &&
    previousDriverId !== driverId &&
    previousDriverId !== actorId
  ) {
    await notifyDriverRemoved(booking, previousDriverId, actorId, ctx);
  }
  // QA-14 notices (next to the ones above; legacy channels are skipped).
  void noticeTripUpdated({
    before: existing.toObject(),
    after: booking.toObject(),
    actor: user,
    payload: payload as unknown as Record<string, unknown>,
    isDriverArrival,
    isNoShow,
    gpsFlags,
    overridden: Boolean(ruleOverride?.overridden),
    overrideReason: extras.adminOverrideReason,
  });
  return presentBookingForViewer(booking.toObject(), user.role);
};
