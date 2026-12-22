/** Create a booking (single or recurring) with a server-side fare. */
import { assertFundingSourceAllowed, getDataScope } from "../../../helpers/dataScope";
import { Booking } from "./booking.model";
import { IBooking } from "./booking.interface";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../errors/ApiErrors";
import { StatusCodes } from "http-status-codes";
import { generateRecurringDates } from "../../../util/recurringBooking";
import { Types } from "mongoose";
import { randomUUID } from "crypto";
import {
  bookingQueue,
  bookingQueueEvents,
  CREATE_RECURRING_BOOKINGS_JOB,
} from "../../../queue/booking.queue";
import { User } from "../user";
import { USER_ROLES } from "../../../enums/user";
import {
  pendingBookingNotificationCopy,
  presentBookingForViewer,
  presentBookingsForViewer,
  toBookingErrorMessage,
  userDisplayName,
} from "./booking.presenter";
import { errorLogger } from "../../../shared/logger";
import { applyServerFare } from "./pricing/fareAdjustments";
import { getTripPrice } from "./pricing/tripQuote";
import {
  assertContractRulesBeforePrice,
  assertMaxMilesAfterQuote,
  companionChargeFor,
  evaluateRecurringDates,
} from "./booking.contractRules";
import { parseSelectedRouteMiles, toMoney } from "./pricing/tripPricing";
import {
  notifyStaff,
  sendNotifications,
  sendPushNotification,
} from "../../../helpers/notificationsHelper";
import { buildTripContext, shortDate, tripStatusCopy } from "./booking.notificationCopy";
import { LOCKED_FARE_FIELDS } from "./booking.constant";
import { pickupAppointmentError } from "../appApi";
import { BOOKING_JOB_WAIT_MS } from "./booking.constant";
import { assertAssignableDriver } from "./booking.driverEligibility";
import { RecentAddressServices } from "../recentAddress";
import { buildAuditEntry, channelForRole, CHANNEL_LABELS } from "./booking.audit";
import {
  addPayerCharge,
  legQuote,
  returnLegFields,
  returnScheduleError,
} from "./booking.roundTrip";
import { limitsIn, noticeBookingBlocked, noticeTripsCreated } from "./booking.notify";
import { assignmentFields, assignWarnings, MutationWarnings } from "./booking.assignment";
import { manualPickupWarning, resolvePickupTimeSource } from "./booking.pickupTime";
import { isDriverOnDuty } from "../driverduty";

/** Set by the server only (status flow / audit), never taken from the body. */
const SERVER_OWNED_FIELDS = [
  "noShowAt",
  "noShowBy",
  "noShowReason",
  "cancellationReason",
  "cancelledBy",
  "driverArrivedAt",
  "driverPicupAt",
  "driverDropOffAt",
  "adminStatus",
  "isApproved",
  "ruleOverrides",
  "bookingChannel",
  "auditTrail",
  "reservationId",
  "legRole",
  "linkedLegId",
  "willCall",
  "willCallStatus",
  "willCallRequestedAt",
  "willCallActivatedAt",
  // QA 2026-12-22: set from the assigned driver / the server.
  "vehicleId",
  "vehicle",
  "assignSeq",
  "pickupTimeSource",
] as const;

/** What a rider may not choose for their own booking (staff may). */
const STAFF_ONLY_CREATE_FIELDS = [
  "userId",
  "driverId",
  "countyId",
  "payerSource",
  "adminOverride",
  "adminOverrideReason",
  "internalPrivateNote",
  // Billing miles come from the map route the dispatcher picked.
  "selectedRouteMiles",
] as const;

/** Whole days from `a` to `b` ("YYYY-MM-DD"). */
const daysFrom = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) || 0;
/** `day` moved by `n` days ("YYYY-MM-DD"). */
export const shiftDay = (day: string, n: number) =>
  n ? new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10) : day;

export const createBookingIntoDB = async (
  user: JwtPayload,
  payload: IBooking,
  /** QA 2026-12-22: filled with plain-sentence warnings for the response. */
  warnings: MutationWarnings = [],
) => {
  // remove locked fare fields from payload
  for (const key of LOCKED_FARE_FIELDS) {
    delete payload[key];
  }
  const writable = payload as unknown as Record<string, unknown>;
  // Request-only hints: whether the pickup is the suggestion or typed (D).
  const pickupHints = {
    pickupTimeSource: writable.pickupTimeSource,
    suggestedPickupTime: writable.suggestedPickupTime,
    routeDurationMinutes: writable.routeDurationMinutes,
  };
  delete writable.suggestedPickupTime;
  delete writable.routeDurationMinutes;
  for (const key of SERVER_OWNED_FIELDS) delete writable[key];
  payload.pickupTimeSource = resolvePickupTimeSource({
    pickupTimeSource: pickupHints.pickupTimeSource,
    suggestedPickupTime: pickupHints.suggestedPickupTime,
    pickupTime: payload.pickupTime,
  });

  const timeError = pickupAppointmentError(
    payload.pickupTime,
    payload.appointmentTime,
  );
  if (timeError) throw new ApiError(StatusCodes.BAD_REQUEST, timeError);
  const actor = await User.findById(user.id).select("role").lean();

  // A rider books for themself, under their own funding source (resolved from
  // their profile / pickup point), and can't use the admin override. Before,
  // `userId`, `countyId`, `payerSource` and `adminOverride` were all taken
  // from the body: book in another rider's name, bill a 100%-free funding
  // source, or skip program rules.
  if ((actor?.role ?? user.role) === USER_ROLES.USER) {
    for (const key of STAFF_ONLY_CREATE_FIELDS) delete writable[key];
  }

  // Manual entry: a dispatcher books the same way as an admin.
  if (
    actor?.role === USER_ROLES.SUPER_ADMIN ||
    actor?.role === USER_ROLES.DISPATCHER
  ) {
    payload.isApproved = "approved";
    if (payload.driverId) await assertAssignableDriver(payload.driverId);
    payload.bookingStatus = payload.driverId ? "assigned" : "confirmed";
    // The driver is notified after the booking is saved (see notifyAssignment),
    // so the text can carry the trip number and the rider's name.
  } else {
    payload.isApproved = "pending";
    payload.bookingStatus = "pending";
    delete payload.driverId;
  }

  payload.userId = new Types.ObjectId(payload.userId ?? user.id);
  const riderId =
    actor?.role === USER_ROLES.USER ? user.id : String(payload.userId);
  const bookingExtras = payload as IBooking & {
    countyId?: string;
    adminOverride?: boolean;
    adminOverrideReason?: string;
    actualGpsMileage?: number;
  };
  // A round trip is two trips (outbound + return), each counted in the
  // rider's daily / monthly limits on its own date.
  const isRoundTrip = payload.tripType === "round-trip";
  if (!isRoundTrip) {
    delete payload.returnTime;
    delete payload.returnDate;
  }
  const returnDay = payload.returnDate || payload.serviceDate;
  const rules = await assertContractRulesBeforePrice({
    pickup: payload.pickupLocation as [number, number],
    dropoff: payload.dropOffLocation as [number, number],
    stop: payload.stopAddress?.length
      ? (payload.stopAddress as [number, number])
      : undefined,
    countyId: bookingExtras.countyId?.toString(),
    userId: riderId,
    serviceDate: payload.serviceDate,
    pickupTime: payload.pickupTime,
    tripReason: payload.tripReason,
    passengerSeats: payload.passengerSeats,
    adminOverride: bookingExtras.adminOverride,
    adminOverrideReason: bookingExtras.adminOverrideReason,
    extraTripDates: isRoundTrip ? [returnDay] : undefined,
    // QA-14 N-27 / N-104: a refused booking attempt tells the rider / dispatch.
    onBlocked: (blocked) =>
      void noticeBookingBlocked({
        riderId,
        countyId: blocked.countyId,
        fundingSource: blocked.fundingSource,
        serviceDate: payload.serviceDate,
        actor: user,
        eligibility: blocked.eligibility,
        limits: blocked.limits,
      }),
  });
  // QA-17: staff limited to some Funding Sources book only under those.
  assertFundingSourceAllowed(await getDataScope(user), rules.county._id);
  if (isRoundTrip) {
    // Full date + time: a 10 PM appointment with an 8 AM return the next
    // morning is valid. Minimum gap comes from the Funding Source.
    const scheduleError = returnScheduleError({
      serviceDate: payload.serviceDate,
      appointmentTime: payload.appointmentTime,
      returnDate: payload.returnDate,
      returnTime: payload.returnTime,
      minGapMinutes: rules.county.programRules?.minReturnGapMinutes,
    });
    if (scheduleError) throw new ApiError(StatusCodes.BAD_REQUEST, scheduleError);
  }
  const quote = await getTripPrice({
    pickup: payload.pickupLocation as [number, number],
    dropoff: payload.dropOffLocation as [number, number],
    stop: payload.stopAddress?.length
      ? (payload.stopAddress as [number, number])
      : undefined,
    countyId: bookingExtras.countyId?.toString() ?? String(rules.county._id),
    userId: riderId,
    tripType: payload.tripType,
    mobilityRequirements: payload.mobilityRequirements?.toString(),
    serviceDate: payload.serviceDate,
    actualGpsMileage: bookingExtras.actualGpsMileage,
    selectedRouteMiles: payload.selectedRouteMiles ?? undefined,
  });
  // One-way trips have no return leg, so a return pick is not stored.
  if (payload.selectedRouteMiles) {
    payload.selectedRouteMiles =
      parseSelectedRouteMiles({
        outbound: payload.selectedRouteMiles.outbound,
        return:
          payload.tripType === "round-trip"
            ? payload.selectedRouteMiles.return
            : undefined,
      }) ?? null;
  }
  // Each leg is its own trip: its own miles (max-miles rule), fare, co-pay
  // and per-trip charges.
  const companionFee = companionChargeFor(rules.county, payload.passengerSeats);
  const legQuotes = (isRoundTrip ? [legQuote(quote, 0), legQuote(quote, 1)] : [quote]).map(
    (q) => addPayerCharge(q, companionFee),
  );
  for (const q of legQuotes) {
    assertMaxMilesAfterQuote({
      county: rules.county,
      zone: q.zone,
      tripReason: payload.tripReason,
      billingMileage: q.billingMileage,
      adminOverride: bookingExtras.adminOverride,
      adminOverrideReason: bookingExtras.adminOverrideReason,
      priorViolations: rules.violations,
    });
  }
  payload.countyId = rules.county._id;
  // Audit: an override is saved on the trip with who / why / which rules.
  if (rules.overridden) {
    payload.ruleOverrides = [
      {
        at: new Date(),
        by: new Types.ObjectId(user.id),
        role: actor?.role ?? user.role,
        action: "create",
        reason: bookingExtras.adminOverrideReason?.trim(),
        violations: rules.violations,
      },
    ];
  }
  // Store the payer on the booking itself so reads never need County.payersId.
  if (!payload.payerSource && rules.county.payersId) {
    payload.payerSource = new Types.ObjectId(String(rules.county.payersId));
  }
  applyServerFare(payload, legQuotes[0]);

  // QA 2026-12-22 (C): booked with a driver = assigned now, with their vehicle.
  if (payload.driverId) {
    Object.assign(payload, await assignmentFields(payload.driverId));
    payload.assignSeq = 1;
  }

  /**
   * Every saved booking tells the dispatch dashboard (was: only rider
   * bookings still pending, and only one super admin). The staff member who
   * made it is not told about their own booking. A recurring series is one
   * notice for all its trips (count + ids), linked to the first trip.
   * Round trip without a return time = will-call return: its own notice.
   * The rider gets a booking confirmation. Never throws.
   */
  const notifyBookingCreated = async (
    bookingIds: string[],
    opts: { returnLegId?: string } = {},
  ) => {
    if (!bookingIds.length) return;
    try {
      const first = bookingIds[0];
      const count = bookingIds.length;
      const rider = await User.findById(payload.userId)
        .select("firstName middleName lastName")
        .lean();
      const copy = pendingBookingNotificationCopy(rider, payload);
      const name = userDisplayName(rider);
      const pending = payload.isApproved !== "approved";
      await notifyStaff({
        event: "booking.created",
        text: count > 1 ? `${name} booked ${count} recurring trips` : copy.text,
        description: `${copy.description}${pending ? " Waiting for approval." : ""}`,
        entityType: count > 1 ? "booking_series" : "booking",
        entityId: first,
        sender: user.id,
        excludeUserIds: [user.id],
        data: { bookingIds, count, pending },
      });
      const willCall = payload.tripType === "round-trip" && !payload.returnTime;
      if (willCall) {
        await notifyStaff({
          event: "booking.will_call",
          text: `Will-call return for ${name}`,
          description: `Round trip on ${shortDate(payload.serviceDate)} with a will-call return: the rider calls when ready to go back.`,
          entityType: "booking",
          // Opens the return leg itself (the one dispatch activates).
          entityId: opts.returnLegId ?? first,
          sender: user.id,
          excludeUserIds: [user.id],
        });
      }
      const riderCopy = pending
        ? {
            title: "Booking request received",
            body:
              count > 1
                ? `Your ${count} recurring trips were received and are waiting for approval.`
                : `Your trip on ${shortDate(payload.serviceDate)} at ${payload.pickupTime} was received and is waiting for approval.`,
          }
        : {
            title: "Booking confirmed",
            body:
              count > 1
                ? `Your ${count} recurring trips are confirmed.`
                : `Your trip on ${shortDate(payload.serviceDate)} at ${payload.pickupTime} is confirmed.`,
          };
      if (String(payload.userId) !== String(user.id) || actor?.role === USER_ROLES.USER) {
        await sendNotifications({
          receiver: payload.userId,
          sender: user.id,
          recipientRole: USER_ROLES.USER,
          text: riderCopy.title,
          description: riderCopy.body,
          referenceId: first,
          screen: "booking",
          type: "user",
          event: "booking.confirmed",
          dedupeKey: `booking.confirmed:${first}:${pending ? "received" : "confirmed"}`,
        });
      }
    } catch (error) {
      errorLogger.error("Booking created notice failed", error);
    }
  };

  /** Staff booked with a driver: tell the driver (dynamic text). */
  const notifyAssignment = async (
    booking: { _id: unknown; userId?: unknown; driverId?: unknown },
    count = 1,
  ) => {
    if (!booking.driverId) return;
    try {
      const ctx = await buildTripContext(booking);
      const referenceId = String(booking._id);
      const data = { screen: "booking", referenceId, bookingStatus: "assigned" };
      const driverCopy =
        count > 1
          ? {
              title: `${count} new trips assigned`,
              body: `Recurring trips with ${ctx.riderName}, first one on ${ctx.date}${ctx.time ? ` at ${ctx.time}` : ""}.`,
            }
          : tripStatusCopy("assigned", "driver", ctx);
      await sendNotifications({
        receiver: booking.driverId,
        sender: user.id,
        text: driverCopy.title,
        description: driverCopy.body,
        referenceId,
        screen: "booking",
        type: "user",
      });
      // Push goes only to the assigned driver (riders get a push only on arrival).
      await sendPushNotification({
        userIds: String(booking.driverId),
        ...driverCopy,
        data,
      });
    } catch (error) {
      // The booking is saved; a failed notification must not fail the request.
    }
  };

  /** The passenger's recent addresses (never fails the booking). */
  const rememberAddresses = () =>
    RecentAddressServices.recordAddresses(payload.userId, [
      { address: payload.pickupAddress, location: payload.pickupLocation },
      { address: payload.stopAddressText, location: payload.stopAddress },
      { address: payload.dropOffAddress, location: payload.dropOffLocation },
    ]);

  // Where it came from (from the signed-in role, never the body) and the
  // first audit entry. Kept on every recurring copy too.
  const actorRole = actor?.role ?? user.role;
  payload.bookingChannel = channelForRole(actorRole);
  payload.auditTrail = [
    await buildAuditEntry(user, "submitted", `Trip submitted via ${CHANNEL_LABELS[payload.bookingChannel]}`, {
      role: actorRole,
      reason: rules.overridden ? bookingExtras.adminOverrideReason : undefined,
    }),
  ];

  // QA 2026-12-22: warnings for the response (never block the booking).
  if (payload.driverId) {
    const onDuty = await isDriverOnDuty(String(payload.driverId)).catch(() => true);
    warnings.push(
      ...(await assignWarnings({
        bookingId: null,
        driverId: payload.driverId,
        serviceDate: payload.serviceDate,
        pickupTime: payload.pickupTime,
        onDuty,
      })),
    );
  }
  if (payload.pickupTimeSource === "manual") {
    const late = await manualPickupWarning(payload, pickupHints.routeDurationMinutes);
    if (late) warnings.push(late);
  }

  const reservationId = isRoundTrip ? randomUUID() : undefined;
  const returnDayOffset = isRoundTrip ? daysFrom(payload.serviceDate, returnDay) : 0;
  /**
   * The return leg of a round trip: addresses reversed, its own date / time
   * (or Will Call), its own fare and co-pay (leg 2 of the quote).
   */
  const buildReturnLeg = () => {
    const leg = {
      ...(payload as unknown as Record<string, unknown>),
      ...returnLegFields(payload as unknown as Record<string, unknown>),
      legRole: "return",
      stopAddress: undefined,
      stopAddressText: undefined,
      returnTime: undefined,
      returnDate: undefined,
      selectedRouteMiles:
        payload.selectedRouteMiles?.return != null
          ? { outbound: payload.selectedRouteMiles.return }
          : null,
    } as unknown as IBooking & Record<string, unknown>;
    // A Will Call return is not dispatched until dispatch activates it.
    if (leg.willCall) {
      delete leg.driverId;
      leg.vehicleId = null;
      leg.vehicle = null;
      leg.assignSeq = 0;
      if (leg.bookingStatus === "assigned") leg.bookingStatus = "confirmed";
    }
    applyServerFare(leg, legQuotes[1]);
    return leg;
  };

  if (!payload.recurringBooking && isRoundTrip) {
    const outId = new Types.ObjectId();
    const retId = new Types.ObjectId();
    const outbound = {
      ...payload,
      _id: outId,
      reservationId,
      legRole: "outbound" as const,
      linkedLegId: retId,
    };
    const ret = { ...buildReturnLeg(), _id: retId, reservationId, linkedLegId: outId };
    let createdOut;
    let createdRet;
    try {
      createdOut = await Booking.create(outbound);
      createdRet = await Booking.create(ret);
    } catch (error) {
      // Both legs or neither.
      await Booking.deleteMany({ _id: { $in: [outId, retId] } });
      throw error;
    }
    await rememberAddresses();
    await notifyBookingCreated([String(outId)], { returnLegId: String(retId) });
    await notifyAssignment(createdOut.toObject());
    if (createdRet.driverId) await notifyAssignment(createdRet.toObject());
    void noticeTripsCreated({
      trips: [createdOut.toObject(), createdRet.toObject()],
      actor: user,
      roundTrip: true,
      overrideReason: bookingExtras.adminOverrideReason,
    });
    return {
      ...presentBookingForViewer(createdOut.toObject(), actor?.role),
      returnLeg: presentBookingForViewer(createdRet.toObject(), actor?.role),
    };
  }

  if (!payload.recurringBooking) {
    const created = await Booking.create(payload);
    await rememberAddresses();
    await notifyBookingCreated([created._id.toString()]);
    await notifyAssignment(created.toObject());
    void noticeTripsCreated({
      trips: [created.toObject()],
      actor: user,
      overrideReason: bookingExtras.adminOverrideReason,
    });
    return presentBookingForViewer(created.toObject(), actor?.role);
  }
  if (!payload.endDate) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "End date is required for recurring booking.",
    );
  }

  if (!payload.selectedDate || payload.selectedDate.length === 0) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Please select at least one recurring day.",
    );
  }
  const selectedDays = Array.isArray(payload.selectedDate)
    ? payload.selectedDate
    : [payload.selectedDate];
  const recurringDates = generateRecurringDates(
    payload.serviceDate,
    payload.endDate,
    selectedDays,
  );
  if (!recurringDates.length) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "No booking dates found for the selected days and date range.",
    );
  }
  // The rule check above saw only the first date: check every occurrence
  // against the funding source's effective dates and trip limits too.
  if (!rules.overridden) {
    const dateViolations = await evaluateRecurringDates({
      county: rules.county,
      userId: riderId,
      // One entry per trip: a round trip adds its return leg's date.
      dates: recurringDates.flatMap((day) =>
        isRoundTrip ? [day, shiftDay(day, returnDayOffset)] : [day],
      ),
    });
    if (dateViolations.length) {
      void noticeBookingBlocked({
        riderId,
        countyId: rules.county._id,
        fundingSource: rules.county.name,
        serviceDate: payload.serviceDate,
        actor: user,
        limits: limitsIn(dateViolations),
      });
      throw new ApiError(StatusCodes.BAD_REQUEST, dateViolations.join(" "));
    }
  }
  const recurringBatchId = randomUUID();
  // Job data is JSON: ids go as strings, the worker turns them back.
  const forJob = (doc: Record<string, unknown>) => ({
    ...doc,
    userId: String(doc.userId),
    mobilityRequirements: String(doc.mobilityRequirements),
    payerSource: doc.payerSource ? String(doc.payerSource) : null,
    driverId: doc.driverId ? String(doc.driverId) : null,
    vehicleId: doc.vehicleId ? String(doc.vehicleId) : null,
  });
  let created: unknown;
  try {
    await bookingQueueEvents.waitUntilReady();
    const job = await bookingQueue.add(CREATE_RECURRING_BOOKINGS_JOB, {
      dates: recurringDates,
      payload: {
        ...forJob(payload as unknown as Record<string, unknown>),
        selectedDate: selectedDays,
        bookingStatus: "pending",
        recurringBatchId,
      },
      // Round trip: each date also gets its return leg, `returnDayOffset`
      // days later (1 = next morning).
      returnLeg: isRoundTrip
        ? {
            ...forJob(buildReturnLeg() as unknown as Record<string, unknown>),
            selectedDate: selectedDays,
            bookingStatus: "pending",
            recurringBatchId,
          }
        : undefined,
      returnDayOffset,
    });

    created = await job.waitUntilFinished(
      bookingQueueEvents,
      BOOKING_JOB_WAIT_MS,
    );
  } catch (error) {
    await Booking.deleteMany({ recurringBatchId });
    throw new ApiError(StatusCodes.BAD_REQUEST, toBookingErrorMessage(error));
  }
  // Notices only after the trips are safely saved, and outside the try: a
  // failed notice must never delete the bookings that were just created.
  const trips = (Array.isArray(created) ? created : []) as {
    _id: unknown;
    userId?: unknown;
    driverId?: unknown;
  }[];
  if (trips.length) await rememberAddresses();
  await notifyBookingCreated(trips.map((trip) => String(trip._id)));
  if (trips.length) {
    await notifyAssignment(trips[0], trips.length);
  }
  void noticeTripsCreated({
    trips,
    actor: user,
    recurring: true,
    overrideReason: bookingExtras.adminOverrideReason,
  });
  return presentBookingsForViewer(created as never, actor?.role);
};
