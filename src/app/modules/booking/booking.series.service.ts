/**
 * QA 23 Dec 2026: actions on the trips linked to one booking.
 *
 * Scopes:
 * - "both":   this trip and the other leg of the same round trip
 * - "future": this trip and the later trips of its recurring series
 * - "series": every trip of the series that has not started yet
 *
 * Each trip goes through the normal update / create, so its own fee, audit
 * entry, permission check and notices are the same as when done one by one.
 * A trip that is under way or closed is never touched by a scope.
 */
import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../errors/ApiErrors";
import { addScopeToFilter, assertRecordInScope, getDataScope } from "../../../helpers/dataScope";
import { businessToday } from "../../../util/businessTime";
import { generateRecurringDates } from "../../../util/recurringBooking";
import { formatTripNumber } from "../../../util/tripNumber";
import { dispatcherCan } from "../../middlewares/checkDispatcherRoute";
import { USER_ROLES } from "../../../enums/user";
import { clockToMinutes } from "../appApi";
import { awaitingApproval, buildAuditEntry, pushAudit } from "./booking.audit";
import { createBookingIntoDB, shiftDay } from "./booking.create.service";
import { IBooking } from "./booking.interface";
import { Booking } from "./booking.model";
import { fareAfterChargeOutcome } from "./pricing/fareAdjustments";
import { cancelCharges, updateBookingInDB } from "./booking.update.service";

export const SERIES_SCOPES = ["both", "future", "series"] as const;
export type SeriesScope = (typeof SERIES_SCOPES)[number];

/** Trips of one scope action (a year of a daily round trip is more than enough). */
const MAX_SERIES_TRIPS = 750;

type SeriesTrip = IBooking & { _id: unknown };

/** Nobody has started driving to it: waiting, approved or assigned. */
const notStarted = (t: Pick<IBooking, "bookingStatus" | "driverArrivedAt">) =>
  ["pending", "assigned"].includes(t.bookingStatus) ||
  (t.bookingStatus === "confirmed" && !t.driverArrivedAt);

const loadTarget = async (id: string, user: JwtPayload): Promise<SeriesTrip> => {
  if (!/^[0-9a-f]{24}$/i.test(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid booking id");
  }
  const trip = (await Booking.findById(id).lean()) as SeriesTrip | null;
  if (!trip) throw new ApiError(StatusCodes.NOT_FOUND, "Booking not found");
  assertRecordInScope(await getDataScope(user), trip.countyId, "Booking not found");
  return trip;
};

/** The trip itself plus its not-started leg / series trips, in date order. */
const relatedTrips = async (target: SeriesTrip, user: JwtPayload): Promise<SeriesTrip[]> => {
  const or: Record<string, unknown>[] = [{ _id: target._id }];
  if (target.linkedLegId) or.push({ _id: target.linkedLegId });
  if (target.recurringBatchId) {
    or.push({
      recurringBatchId: target.recurringBatchId,
      serviceDate: { $gte: businessToday() },
    });
  }
  const filter: Record<string, unknown> = { $or: or };
  addScopeToFilter(filter, await getDataScope(user));
  const found = (await Booking.find(filter)
    .sort({ serviceDate: 1, pickupTime: 1 })
    .limit(MAX_SERIES_TRIPS)
    .lean()) as unknown as SeriesTrip[];
  return found.filter((t) => notStarted(t));
};

/** Which scopes a trip falls under, seen from the trip staff clicked. */
export const scopesOf = (
  target: Pick<SeriesTrip, "_id" | "linkedLegId" | "recurringBatchId" | "serviceDate">,
  trip: Pick<SeriesTrip, "_id" | "recurringBatchId" | "serviceDate">,
): SeriesScope[] => {
  const self = String(trip._id) === String(target._id);
  const linked = Boolean(target.linkedLegId) && String(trip._id) === String(target.linkedLegId);
  const inSeries =
    Boolean(target.recurringBatchId) && trip.recurringBatchId === target.recurringBatchId;
  const scopes: SeriesScope[] = [];
  if (linked || (self && target.linkedLegId)) scopes.push("both");
  if (inSeries && String(trip.serviceDate) >= String(target.serviceDate)) scopes.push("future");
  if (inSeries) scopes.push("series");
  return scopes;
};

/** GET /booking/:id/series — the linked trips with what cancelling each would charge. */
export const getBookingSeriesFromDB = async (id: string, user: JwtPayload) => {
  const target = await loadTarget(id, user);
  const trips = await relatedTrips(target, user);
  const rows = [];
  for (const trip of trips) {
    const scopes = scopesOf(target, trip);
    if (!scopes.length) continue;
    const c = await cancelCharges(trip, { chargeAsNoShow: false });
    const fare = fareAfterChargeOutcome(
      c.fundingSourceCharge,
      c.passengerCopay,
      trip.cancellationOutcome ?? "both",
    );
    rows.push({
      id: String(trip._id),
      tripNumber: formatTripNumber(trip._id),
      legRole: trip.legRole ?? null,
      serviceDate: trip.serviceDate,
      pickupTime: trip.pickupTime,
      appointmentTime: trip.legRole === "return" ? null : trip.appointmentTime,
      bookingStatus: trip.bookingStatus,
      scopes,
      cancelFee: {
        passengerCoPay: fare.passengerCoPay,
        organizationContribution: fare.organizationContribution,
        totalPrice: fare.totalPrice,
      },
    });
  }
  return { trips: rows };
};

/** The scope's trips staff were shown; one that appeared or started since is left alone. */
const pickedTrips = async (
  id: string,
  scope: SeriesScope,
  bookingIds: string[],
  user: JwtPayload,
) => {
  const target = await loadTarget(id, user);
  const shown = new Set(bookingIds.map(String));
  const trips = (await relatedTrips(target, user)).filter(
    (t) => shown.has(String(t._id)) && scopesOf(target, t).includes(scope),
  );
  if (!trips.length) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      "These trips have changed. Reload the page and try again.",
    );
  }
  return { target, trips };
};

type SeriesResult = {
  updated: string[];
  failed: { tripNumber: string; message: string }[];
  /** Shown before, but started / closed meanwhile. */
  notChanged: number;
};

/** One by one: a refused trip is reported and the others still go through. */
const eachTrip = async (
  trips: SeriesTrip[],
  requested: number,
  work: (trip: SeriesTrip) => Promise<unknown>,
): Promise<SeriesResult> => {
  const result: SeriesResult = {
    updated: [],
    failed: [],
    notChanged: Math.max(0, requested - trips.length),
  };
  for (const trip of trips) {
    const tripNumber = formatTripNumber(trip._id);
    try {
      await work(trip);
      result.updated.push(tripNumber);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      result.failed.push({ tripNumber, message: error.message });
    }
  }
  return result;
};

/** POST /booking/:id/series-cancel */
export const cancelSeriesInDB = async (
  id: string,
  body: { scope: SeriesScope; bookingIds: string[]; cancellationReason: string; note?: string },
  user: JwtPayload,
) => {
  const { trips } = await pickedTrips(id, body.scope, body.bookingIds, user);
  // Declining a request needs "approve", the same as on a single trip (QA-17).
  if (
    user.role === USER_ROLES.DISPATCHER &&
    trips.some(awaitingApproval) &&
    !(await dispatcherCan(String(user.id), ["/bookings"], "approve"))
  ) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "Some of these trips are still waiting for approval. You need the approve permission to decline them.",
    );
  }
  return eachTrip(trips, new Set(body.bookingIds).size, (trip) =>
    updateBookingInDB(
      String(trip._id),
      {
        bookingStatus: "cancelled",
        cancellationReason: body.cancellationReason,
        ...(body.note ? { note: body.note } : {}),
        // Still waiting for approval = declined, same as a single cancel.
        ...(awaitingApproval(trip) ? { isApproved: "rejected" } : {}),
      } as unknown as IBooking,
      user,
    ),
  );
};

/** POST /booking/:id/series-times — new times for the same leg on the later dates. */
export const updateSeriesTimesInDB = async (
  id: string,
  body: {
    scope: "future" | "series";
    bookingIds: string[];
    pickupTime?: string;
    appointmentTime?: string;
  },
  user: JwtPayload,
) => {
  const { target, trips } = await pickedTrips(id, body.scope, body.bookingIds, user);
  const isReturn = target.legRole === "return";
  // Outbound times never go onto a return leg (or the other way round).
  const sameLeg = trips.filter((t) => (t.legRole ?? null) === (target.legRole ?? null));
  return eachTrip(sameLeg, sameLeg.length, (trip) =>
    updateBookingInDB(
      String(trip._id),
      {
        ...(body.pickupTime ? { pickupTime: body.pickupTime, pickupTimeSource: "manual" } : {}),
        ...(body.appointmentTime && !isReturn ? { appointmentTime: body.appointmentTime } : {}),
      } as unknown as IBooking,
      user,
    ),
  );
};

/** Booking details a new date of the series copies from its last trip. */
const COPIED_FIELDS = [
  "userId",
  "pickupLocation",
  "dropOffLocation",
  "stopAddress",
  "pickupAddress",
  "dropOffAddress",
  "stopAddressText",
  "mobilityRequirements",
  "tripNote",
  "internalPrivateNote",
  "tripReason",
  "passengerSeats",
  "programContext",
  "appointmentTime",
  "pickupTime",
  "selectedDate",
  "countyId",
] as const;

/**
 * POST /booking/:id/series-extend — the same weekdays, up to a new end date.
 * The new trips are made by the normal create (rules, limits, fares, pending
 * approval) and only then joined to the series, so a failed create can never
 * remove the trips that already exist.
 */
export const extendSeriesInDB = async (
  id: string,
  body: { endDate: string; excludeDates?: string[] },
  user: JwtPayload,
) => {
  const target = await loadTarget(id, user);
  const batchId = target.recurringBatchId;
  if (!batchId) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "This trip is not part of a recurring booking.");
  }
  const legFilter = (legRole?: "outbound" | "return") =>
    legRole ? { legRole } : { legRole: { $in: [null] } };
  const last = async (legRole?: "outbound" | "return") =>
    (await Booking.findOne({
      recurringBatchId: batchId,
      ...legFilter(legRole),
      bookingStatus: { $ne: "cancelled" },
    })
      .sort({ serviceDate: -1 })
      .lean()) as SeriesTrip | null;
  const out = await last(target.legRole ? "outbound" : undefined);
  if (!out) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Every trip of this recurring booking is cancelled. Create a new booking instead.",
    );
  }
  const lastDay = (await Booking.findOne({
    recurringBatchId: batchId,
    ...legFilter(out.legRole),
  })
    .sort({ serviceDate: -1 })
    .select("serviceDate")
    .lean()) as { serviceDate: string } | null;
  const from = shiftDay(lastDay?.serviceDate ?? out.serviceDate, 1);
  const weekdays = ([] as string[]).concat((out.selectedDate as string | string[]) ?? []);
  const [startDate] = generateRecurringDates(
    from < businessToday() ? businessToday() : from,
    body.endDate,
    weekdays,
    body.excludeDates,
  );
  if (!startDate) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `No new trip dates up to ${body.endDate}. The last trip is on ${lastDay?.serviceDate ?? out.serviceDate}.`,
    );
  }
  const back =
    out.legRole && out.linkedLegId
      ? ((await Booking.findById(out.linkedLegId).lean()) as SeriesTrip | null)
      : null;
  const source = out as unknown as Record<string, unknown>;
  const payload: Record<string, unknown> = {
    tripType: "one-way",
    recurringBooking: true,
    serviceDate: startDate,
    endDate: body.endDate,
    excludeDates: body.excludeDates,
  };
  for (const key of COPIED_FIELDS) {
    if (source[key] !== undefined && source[key] !== null) payload[key] = source[key];
  }
  const miles = (t: SeriesTrip | null) => t?.selectedRouteMiles?.outbound ?? undefined;
  if (miles(out) || miles(back)) {
    payload.selectedRouteMiles = { outbound: miles(out), return: miles(back) };
  }
  if (back) {
    payload.tripType = "round-trip";
    const returnClock = clockToMinutes(String(back.pickupTime ?? ""));
    // A Will Call return stays Will Call: no return time.
    if (returnClock != null && !back.willCall) payload.returnTime = back.pickupTime;
    const dayGap = Math.round(
      (Date.parse(`${back.serviceDate}T00:00:00Z`) - Date.parse(`${out.serviceDate}T00:00:00Z`)) /
        86_400_000,
    );
    payload.returnDate = shiftDay(startDate, dayGap);
  }
  const created = (await createBookingIntoDB(user, payload as unknown as IBooking)) as unknown as {
    _id?: unknown;
    id?: unknown;
    serviceDate?: string;
  }[];
  const ids = (Array.isArray(created) ? created : []).map((t) => String(t._id ?? t.id));
  await Booking.updateMany({ _id: { $in: ids } }, { $set: { recurringBatchId: batchId } });
  await Booking.updateMany({ recurringBatchId: batchId }, { $set: { endDate: body.endDate } });
  await pushAudit(
    id,
    await buildAuditEntry(
      user,
      "edited",
      `Recurring booking extended to ${body.endDate}: ${ids.length} trips added`,
    ),
  );
  return { added: ids.length, endDate: body.endDate };
};
