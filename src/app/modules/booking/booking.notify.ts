/**
 * QA-14: trip events -> notify(). The booking services call these after the
 * change is saved; each one runs in the background and never throws, so a
 * failed notice can't fail (or slow down) the request.
 *
 * The old notices (emitBookingStatus, notifyStaff, notifyDriverRemoved) stay
 * as they are: the catalog lists their channels as `legacy` and notify()
 * skips those, so nobody gets the same notice twice.
 */
import { JwtPayload } from "jsonwebtoken";
import { USER_ROLES } from "../../../enums/user";
import { errorLogger } from "../../../shared/logger";
import {
  describeTripChanges,
  getNotifySettings,
  notify,
  pickupInstant,
  scheduleTripTimers,
  scheduleWillCallLimit,
  resolveTripAlerts,
} from "../notify";
import { User } from "../user";
import { Booking } from "./booking.model";
import { awaitingApproval } from "./booking.audit";

/** A saved trip: Mongoose document or lean object. */
export type TripForNotice = {
  _id: unknown;
  userId?: unknown;
  driverId?: unknown;
  countyId?: unknown;
  serviceDate?: string;
  pickupTime?: string;
  appointmentTime?: string;
  returnTime?: string;
  pickupAddress?: string;
  dropOffAddress?: string;
  passengerCoPay?: number | null;
  bookingStatus?: string;
  isApproved?: string;
  noShowReason?: string;
  legRole?: string;
  linkedLegId?: unknown;
  reservationId?: string;
  recurringBatchId?: string;
  willCall?: boolean;
  willCallStatus?: string;
  ruleOverrides?: unknown[];
  pickupLocation?: unknown;
};

type Actor = JwtPayload;

const OPEN_EXCLUDED = ["cancelled", "completed", "trip-completed", "no-show"] as const;
const FINISHED = ["trip-completed", "completed"];
/** Two trips of one driver closer than this = schedule conflict (N-37). */
const CONFLICT_MINUTES = 60;

const idOf = (v: unknown) =>
  v == null ? "" : String((v as { _id?: unknown })?._id ?? v);

const plain = (b: unknown): TripForNotice =>
  (b && typeof (b as { toObject?: unknown }).toObject === "function"
    ? (b as { toObject: () => unknown }).toObject()
    : b) as TripForNotice;

/** Runs `work` in the background; errors are logged, never thrown. */
const later = (what: string, work: () => Promise<unknown>) => {
  const run = async () => {
    try {
      await work();
    } catch (error) {
      errorLogger.error(`QA-14 trip notice failed (${what})`, error);
    }
  };
  return run();
};

/**
 * Who did it gets no notice, except when the rider did it for themself: the
 * rider still gets the confirmation (request received, cancelled, return asked).
 */
const actorCtx = (actor: Actor | undefined, trip: { userId?: unknown }) => {
  const actorId = actor?.id != null ? String(actor.id) : undefined;
  if (!actorId || actorId === idOf(trip.userId)) return { excludeUserIds: [] as unknown[] };
  return { actorId };
};

const actorName = async (id: unknown) => {
  const u = (await User.findById(idOf(id)).select("firstName lastName").lean()) as
    | { firstName?: string; lastName?: string }
    | null;
  return [u?.firstName, u?.lastName].filter(Boolean).join(" ").trim();
};

/** N-36 / N-105: a contract rule was overridden with a reason. */
export const noticeRuleOverride = (trip: unknown, actor: Actor, reason?: string) =>
  later("rule override", async () => {
    const b = plain(trip);
    await notify("trip.rule_override", {
      booking: b,
      actorId: actor.id,
      vars: { name: (await actorName(actor.id)) || "Staff", reason: reason?.trim() ?? "" },
      dedupeKey: `trip.rule_override:${idOf(b._id)}:${Date.now()}`,
    });
  });

/**
 * N-30 / N-60: a driver was put on the trip. Then N-37: the driver already
 * has another open trip within an hour of this pickup (warns, never blocks).
 */
export const noticeDriverAssigned = (trip: unknown, actor: Actor | undefined) =>
  later("driver assigned", async () => {
    const b = plain(trip);
    if (!b?.driverId) return;
    const id = idOf(b._id);
    const driverId = idOf(b.driverId);
    await notify("trip.driver_assigned", {
      booking: b,
      ...(actor?.id != null ? { actorId: actor.id } : {}),
      dedupeKey: `trip.driver_assigned:${id}:${driverId}`,
    });
    const at = pickupInstant(b.serviceDate, b.pickupTime);
    if (at == null || !b.serviceDate) return;
    const others = (await Booking.find({
      _id: { $ne: b._id },
      driverId: b.driverId,
      serviceDate: b.serviceDate,
      bookingStatus: { $nin: [...OPEN_EXCLUDED] },
    })
      .select("pickupTime")
      .lean()) as { _id: unknown; pickupTime?: string }[];
    const clash = (others ?? []).find((o) => {
      const t = pickupInstant(b.serviceDate, o.pickupTime);
      return t != null && Math.abs(t - at) < CONFLICT_MINUTES * 60_000;
    });
    if (!clash) return;
    // The dispatcher who assigned it is told too: it's a warning for them.
    await notify("trip.schedule_conflict", {
      booking: b,
      excludeUserIds: [],
      vars: { details: `other trip at ${clash.pickupTime ?? ""}` },
      dedupeKey: `trip.schedule_conflict:${id}:${driverId}`,
    });
  });

/**
 * New booking(s) saved: N-15 request, N-16 waiting for approval, N-19
 * same-day, N-20 recurring series (one notice), N-56 round trip (one per
 * reservation), driver assigned at creation, rule override, trip timers.
 */
export const noticeTripsCreated = (params: {
  trips: unknown[];
  actor: Actor;
  recurring?: boolean;
  roundTrip?: boolean;
  overrideReason?: string;
}) =>
  later("trip created", async () => {
    const trips = params.trips.map(plain).filter((t) => t?._id);
    const first = trips[0];
    if (!first) return;
    const id = idOf(first._id);
    const who = actorCtx(params.actor, first);

    if (params.recurring) {
      await notify("trip.series_confirmed", {
        booking: first,
        ...who,
        vars: { count: trips.length },
        dedupeKey: `trip.series_confirmed:${first.recurringBatchId ?? id}`,
      });
    } else {
      await notify("trip.requested", { booking: first, ...who });
      if (params.roundTrip) {
        const ret = trips.find((t) => t.legRole === "return");
        const details = ret
          ? ret.willCall
            ? "Your return is Will Call: request it in the app when you're ready."
            : `Return pickup at ${ret.pickupTime ?? ""}${ret.serviceDate && ret.serviceDate !== first.serviceDate ? ` on ${ret.serviceDate}` : ""}.`
          : "";
        await notify("trip.round_trip_confirmed", {
          booking: first,
          ...who,
          vars: { details },
          dedupeKey: `trip.round_trip_confirmed:${first.reservationId ?? id}`,
        });
      }
    }
    if (first.isApproved === "pending") {
      await notify("trip.pending_review", { booking: first, ...who });
    }
    const hours = (await getNotifySettings()).timing?.sameDayHours ?? 0;
    const at = pickupInstant(first.serviceDate, first.pickupTime);
    if (hours > 0 && at != null && at - Date.now() <= hours * 3_600_000) {
      await notify("trip.same_day_requested", { booking: first, ...who });
    }
    // A series tells the driver once (first trip), like the old notice.
    for (const trip of params.recurring ? [first] : trips) {
      if (trip.driverId) await noticeDriverAssigned(trip, params.actor);
    }
    if (first.ruleOverrides?.length) {
      await noticeRuleOverride(first, params.actor, params.overrideReason);
    }
    for (const trip of trips) await scheduleTripTimers(trip as never);
  });

/**
 * Booking attempt refused by the rules (no saved trip): N-27 eligibility
 * conflict (one per rider and day), N-104 daily / monthly limit reached.
 */
export const noticeBookingBlocked = (params: {
  riderId?: unknown;
  countyId?: unknown;
  fundingSource?: string;
  serviceDate?: string;
  actor?: Actor;
  eligibility?: string;
  limits?: ("daily" | "monthly")[];
}) =>
  later("booking blocked", async () => {
    const riderId = idOf(params.riderId);
    if (!riderId) return;
    const day = params.serviceDate ?? "";
    const base = {
      // Fills {{riderName}} / {{date}}; there is no saved trip.
      booking: { _id: undefined, userId: riderId, countyId: params.countyId, serviceDate: params.serviceDate },
      riderId,
      countyId: params.countyId,
      entityType: "rider" as const,
      entityId: riderId,
      ...actorCtx(params.actor, { userId: riderId }),
    };
    if (params.eligibility) {
      await notify("trip.eligibility_conflict", {
        ...base,
        vars: { reason: params.eligibility },
        dedupeKey: `trip.eligibility_conflict:${riderId}:${day}`,
      });
    }
    for (const limit of new Set(params.limits ?? [])) {
      await notify("trip.limit_reached", {
        ...base,
        vars: { reason: limit, fundingSource: params.fundingSource || "your Funding Source" },
        dedupeKey: `trip.limit_reached:${riderId}:${limit}:${limit === "daily" ? day : day.slice(0, 7)}`,
      });
    }
  });

/** Which trip limits a list of rule messages hit. */
export const limitsIn = (messages: string[]): ("daily" | "monthly")[] => [
  ...(messages.some((m) => /^Daily trip limit/i.test(m)) ? (["daily"] as const) : []),
  ...(messages.some((m) => /^Monthly trip limit/i.test(m)) ? (["monthly"] as const) : []),
];

/** N-58: the rider asked for the Will Call return; N-61 timer starts. */
export const noticeWillCallRequested = (leg: unknown, actor: Actor, requestedAt: Date) =>
  later("will call requested", async () => {
    const b = plain(leg);
    await notify("trip.will_call_requested", { booking: b, ...actorCtx(actor, b) });
    await scheduleWillCallLimit(b as never, requestedAt);
  });

/**
 * A saved trip edit / status step (PATCH): approval, cancel, no-show, live
 * steps, completed, Will Call, date/time/address changes, driver changes,
 * GPS review flags, rule override, and the trip timers.
 */
/**
 * A trip is rejected (declined) only when it was still pending approval.
 * A cancel never stores "rejected" (updateBookingInDB keeps the approval of a
 * non-pending trip), so a cancel is never a rejection.
 */
export const isRejection = (
  before: { isApproved?: unknown; bookingStatus?: unknown } | null | undefined,
  after: { isApproved?: unknown } | null | undefined,
) =>
  after?.isApproved === "rejected" &&
  before?.isApproved !== "rejected" &&
  awaitingApproval(before);

export const noticeTripUpdated = (params: {
  before: unknown;
  after: unknown;
  actor: Actor;
  payload?: Record<string, unknown>;
  isDriverArrival?: boolean;
  isNoShow?: boolean;
  gpsFlags?: string[];
  overridden?: boolean;
  overrideReason?: string;
}) =>
  later("trip updated", async () => {
    const before = plain(params.before) ?? ({} as TripForNotice);
    const after = plain(params.after);
    if (!after?._id) return;
    const id = idOf(after._id);
    const actor = params.actor;
    const actorId = actor?.id;
    const payload = params.payload ?? {};
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const reason =
      [payload.reason, payload.rejectionReason, payload.cancellationReason]
        .map(text)
        .find(Boolean) ?? "";

    // Decline = { isApproved: "rejected", bookingStatus: "cancelled" } on a
    // trip still waiting for approval: a rejection (N-18) only. A cancel sends
    // just bookingStatus "cancelled": a cancellation (N-23/N-24), never both.
    const rejection = isRejection(before, after);

    // N-17 / N-18
    if (after.isApproved !== before.isApproved) {
      if (after.isApproved === "approved") {
        await notify("trip.approved", { booking: after, actorId });
      } else if (rejection) {
        await notify("trip.rejected", { booking: after, actorId, vars: { reason } });
      }
    }

    const statusNow = (s: string) => after.bookingStatus === s && before.bookingStatus !== s;
    // QA 2026-12-19: a closed trip's urgent alerts need no action any more.
    const closedNow = ["cancelled", "completed", "trip-completed", "no-show"].find(statusNow);
    if (closedNow || (rejection && after.isApproved !== before.isApproved)) {
      // Never blocks the notices below.
      await resolveTripAlerts(
        id,
        rejection ? "Trip declined" : `Trip ${String(closedNow).replace("trip-", "")}`,
      ).catch((e: Error) => errorLogger.error(`resolveTripAlerts failed: ${e?.message}`));
    }
    // N-23 / N-24 / N-63: the rider who cancels gets the confirmation.
    if (statusNow("cancelled") && !rejection) {
      if (actor?.role === USER_ROLES.USER) {
        await notify("trip.cancelled_by_rider", { booking: after, excludeUserIds: [] });
      } else {
        await notify("trip.cancelled_by_staff", { booking: after, actorId, vars: { reason } });
      }
    }
    if (params.isNoShow && statusNow("no-show")) {
      await notify("trip.no_show", { booking: after, actorId, vars: { reason: after.noShowReason ?? "" } });
    }
    if (statusNow("in-progress")) {
      await notify("trip.driver_en_route", { booking: after, actorId });
    }
    if (params.isDriverArrival) {
      await notify("trip.driver_arrived", { booking: after, actorId });
    }
    // N-91: to the rider, even when the rider closed it ("Pay now").
    if (statusNow("completed")) {
      await notify("trip.rating_request", { booking: after, excludeUserIds: [] });
    }
    // N-57: outbound leg done, its Will Call return still waits for the rider.
    if (
      after.legRole === "outbound" &&
      after.linkedLegId &&
      FINISHED.includes(String(after.bookingStatus)) &&
      !FINISHED.includes(String(before.bookingStatus))
    ) {
      const ret = (await Booking.findById(idOf(after.linkedLegId)).lean()) as TripForNotice | null;
      if (ret?.willCall && ret.willCallStatus === "awaiting") {
        await notify("trip.will_call_pending", { booking: ret, actorId });
      }
    }

    // N-59, else N-21 / N-22 / N-25 / N-62 with what changed.
    const activated = after.willCallStatus === "activated" && before.willCallStatus !== "activated";
    if (activated) {
      await notify("trip.will_call_activated", { booking: after, actorId });
    } else {
      const changes = describeTripChanges(before, after);
      if (changes) {
        await notify("trip.changed", {
          booking: after,
          actorId,
          vars: { changes },
          dedupeKey: `trip.changed:${id}:${Date.now()}`,
        });
      }
    }

    // N-34 / N-35 (named after the removed driver); N-30 / N-60 for the new one.
    const prevDriver = idOf(before.driverId);
    const newDriver = idOf(after.driverId);
    if (prevDriver && prevDriver !== newDriver) {
      await notify("trip.driver_removed", {
        booking: { ...after, driverId: before.driverId },
        actorId,
        dedupeKey: `trip.driver_removed:${id}:${prevDriver}:${Date.now()}`,
      });
    }
    if (newDriver && newDriver !== prevDriver) {
      await noticeDriverAssigned(after, actor);
    }

    // N-53: step saved without a verified GPS position (the driver is told too).
    for (const details of params.gpsFlags ?? []) {
      await notify("trip.gps_issue", {
        booking: after,
        excludeUserIds: [],
        vars: { details },
        dedupeKey: `trip.gps_issue:${id}:${after.bookingStatus ?? ""}`,
      });
    }
    if (params.overridden) {
      await noticeRuleOverride(after, actor, params.overrideReason);
    }

    if (
      (["serviceDate", "pickupTime", "bookingStatus"] as const).some(
        (k) => (before[k] ?? "") !== (after[k] ?? ""),
      ) ||
      prevDriver !== newDriver
    ) {
      await scheduleTripTimers(after as never);
    }
  });

// ---------- N-42: driver about 5 minutes away ----------

/** No ETA service: ~1 mile straight line counts as "about 5 minutes". */
export const APPROACHING_METERS = 1609;
const approachingSent = new Set<string>();

const metersApart = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
};

/**
 * Called with the driver's (throttled) live position. On the way to pickup
 * ("in-progress") and within ~1 mile: tell the rider once per trip + time.
 */
export const checkDriverApproaching = (bookingId: string, lat: number, lng: number) =>
  later("driver approaching", async () => {
    if (approachingSent.has(bookingId)) return;
    const b = (await Booking.findById(bookingId)
      .select("userId driverId countyId serviceDate pickupTime pickupAddress dropOffAddress bookingStatus pickupLocation")
      .lean()) as TripForNotice | null;
    if (!b || b.bookingStatus !== "in-progress") return;
    const raw = b.pickupLocation;
    if (!Array.isArray(raw) || raw.length < 2) return;
    const [pLng, pLat] = raw.map(Number);
    if (!Number.isFinite(pLat) || !Number.isFinite(pLng) || (pLat === 0 && pLng === 0)) return;
    if (metersApart({ lat, lng }, { lat: pLat, lng: pLng }) > APPROACHING_METERS) return;
    if (approachingSent.size > 5000) approachingSent.clear();
    approachingSent.add(bookingId);
    await notify("trip.driver_approaching", {
      booking: b,
      vars: { minutes: 5 },
      dedupeKey: `trip.driver_approaching:${bookingId}:${b.serviceDate ?? ""}T${b.pickupTime ?? ""}`,
    });
  });

// ---------- N-52: repeated invalid driver steps ----------

const INVALID_WINDOW_MS = 10 * 60 * 1000;
const INVALID_LIMIT = 3;
const invalidSteps = new Map<string, number[]>();

/**
 * A driver step was refused (out of order). The 3rd refusal for the same
 * driver and trip within 10 minutes tells dispatch. Never changes the refusal.
 */
export const recordInvalidDriverStep = (
  trip: unknown,
  driverId: unknown,
  details: string,
  now = Date.now(),
) => {
  const id = idOf((trip as { _id?: unknown })?._id);
  const driver = idOf(driverId);
  const key = `${id}:${driver}`;
  const recent = (invalidSteps.get(key) ?? []).filter((t) => now - t < INVALID_WINDOW_MS);
  recent.push(now);
  invalidSteps.set(key, recent);
  if (invalidSteps.size > 5000) {
    for (const [k, times] of invalidSteps) {
      if (!times.some((t) => now - t < INVALID_WINDOW_MS)) invalidSteps.delete(k);
    }
  }
  if (recent.length !== INVALID_LIMIT) return;
  void later("invalid transition", async () => {
    const b = plain(trip);
    const driverName = await actorName(driver).catch(() => "");
    await notify("trip.invalid_transition", {
      booking: { ...b, driverId: driver },
      vars: { count: INVALID_LIMIT, details, ...(driverName ? { driverName } : {}) },
      dedupeKey: `trip.invalid_transition:${id}:${driver}:${Math.floor(now / INVALID_WINDOW_MS)}`,
    });
  });
};
