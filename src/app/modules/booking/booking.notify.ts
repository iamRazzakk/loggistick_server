/**
 * QA-14: trip events -> notify(). The booking services call these after the
 * change is saved; each one runs in the background and never throws, so a
 * failed notice can't fail (or slow down) the request.
 *
 * One pipeline (HLD 2026-12-22 §3B): notify() is the only place that writes
 * bell rows, pushes, emails and texts for the trip events the catalog covers.
 * The older calls (emitBookingStatus, notifyDriverRemoved) still send the live
 * `booking:status` event so screens reload; `coveredByNotify()` tells them
 * which people notify() already told, so nobody gets the same notice twice.
 * A change the catalog doesn't cover (e.g. picked up, trip completed, a note
 * edited) keeps the older notice, so nothing goes silent.
 */
import { JwtPayload } from "jsonwebtoken";
import { USER_ROLES } from "../../../enums/user";
import { errorLogger } from "../../../shared/logger";
import {
  NOTIFY_EVENTS,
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
import { STAFF } from "./booking.constant";
import type { TripAudience } from "./booking.events";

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
  /** Bumped on every assign / unassign / reassign (be-booking). */
  assignSeq?: number;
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
  if (!actorId) return { excludeUserIds: [] as unknown[] };
  // The rider is told, but is still who did it (actorId on live events).
  if (actorId === idOf(trip.userId)) return { excludeUserIds: [] as unknown[], causedBy: actorId };
  return { actorId };
};

/**
 * One alert per assignment: the key carries the assignment number, so the
 * same assignment fired twice is dropped (unique dedupeKey) while a real
 * reassignment, even back to the same driver, is a new alert.
 */
export const driverAssignedKey = (trip: { _id?: unknown; driverId?: unknown; assignSeq?: number }) =>
  `trip.driver_assigned:${idOf(trip._id)}:${idOf(trip.driverId)}:${trip.assignSeq ?? 0}`;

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
      dedupeKey: driverAssignedKey(b),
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
    // The dispatcher who assigned it is told too (bell row): it's a warning
    // for them. Their own live toast is skipped (actorId): the assign screen
    // already warns about the overlap in its one toast.
    await notify("trip.schedule_conflict", {
      booking: b,
      excludeUserIds: [],
      ...(actor?.id != null ? { causedBy: actor.id } : {}),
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
    // One booking = one app / dashboard notice per person (HLD §3B). The
    // main one: waiting for approval > recurring series > round trip >
    // request. The others add only their email.
    const pending = first.isApproved === "pending";
    const main = pending
      ? "trip.pending_review"
      : params.recurring
        ? "trip.series_confirmed"
        : params.roundTrip
          ? "trip.round_trip_confirmed"
          : "trip.requested";
    const channelsFor = (key: string) => (key === main ? {} : { channels: ["email" as const] });

    if (params.recurring) {
      await notify("trip.series_confirmed", {
        booking: first,
        ...who,
        ...channelsFor("trip.series_confirmed"),
        vars: { count: trips.length },
        dedupeKey: `trip.series_confirmed:${first.recurringBatchId ?? id}`,
      });
    } else if (first.isApproved === "approved") {
      // QA 12/22 E: staff booked it (Manual Entry) and it is already
      // Confirmed / Assigned. Staff still see the new trip, but the rider is
      // told it is confirmed, not "We'll let you know when it's confirmed."
      // Same rider channels as the request notice had (email + push).
      const isMain = main === "trip.requested";
      if (isMain) {
        await notify("trip.requested", { booking: first, ...who, only: ["dispatch", "admin"] });
      }
      await notify("trip.approved", {
        booking: first,
        ...who,
        only: ["rider"],
        channels: isMain ? ["email", "push"] : ["email"],
      });
    } else {
      await notify("trip.requested", { booking: first, ...who, ...channelsFor("trip.requested") });
    }
    if (!params.recurring) {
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
          ...channelsFor("trip.round_trip_confirmed"),
          vars: { details },
          dedupeKey: `trip.round_trip_confirmed:${first.reservationId ?? id}`,
        });
      }
    }
    if (pending) {
      await notify("trip.pending_review", { booking: first, ...who });
    }
    const hours = (await getNotifySettings()).timing?.sameDayHours ?? 0;
    const at = pickupInstant(first.serviceDate, first.pickupTime);
    if (hours > 0 && at != null && at - Date.now() <= hours * 3_600_000) {
      // QA 12/22 round 5 #16: a same-day trip staff saved already Confirmed /
      // Assigned has told the rider "is confirmed" (trip.approved above), so
      // "We received your same-day request... Dispatch is on it." goes to
      // staff only. A request still waiting for approval keeps the rider text.
      await notify("trip.same_day_requested", {
        booking: first,
        ...who,
        ...(first.isApproved === "approved" ? { only: ["dispatch" as const, "admin" as const] } : {}),
      });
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

type TripUpdateInput = {
  before: unknown;
  after: unknown;
  actor: Actor;
  payload?: Record<string, unknown>;
  isDriverArrival?: boolean;
  isNoShow?: boolean;
};

/**
 * What a saved edit / status step means for notices. Pure: the same answer
 * drives noticeTripUpdated (what notify() sends) and coveredByNotify (who the
 * older live-event path must not tell again).
 */
const planTripUpdate = (params: TripUpdateInput) => {
  const before = plain(params.before) ?? ({} as TripForNotice);
  const after = plain(params.after) ?? ({} as TripForNotice);
  const statusNow = (s: string) => after.bookingStatus === s && before.bookingStatus !== s;
  // Decline = { isApproved: "rejected", bookingStatus: "cancelled" } on a
  // trip still waiting for approval: a rejection (N-18) only. A cancel sends
  // just bookingStatus "cancelled": a cancellation (N-23/N-24), never both.
  const rejection = isRejection(before, after);
  const approvalChanged = after.isApproved !== before.isApproved;
  const cancelled = statusNow("cancelled") && !rejection;
  const willCallActivated = after.willCallStatus === "activated" && before.willCallStatus !== "activated";
  const prevDriver = idOf(before.driverId);
  const newDriver = idOf(after.driverId);
  return {
    before,
    after,
    rejection,
    // N-17 / N-18
    approved: approvalChanged && after.isApproved === "approved",
    rejected: approvalChanged && rejection,
    // QA 2026-12-19: a closed trip's urgent alerts need no action any more.
    closedNow: ["cancelled", "completed", "trip-completed", "no-show"].find(statusNow),
    // N-23 / N-24 / N-63: the rider who cancels gets the confirmation.
    cancelledBy: cancelled ? (params.actor?.role === USER_ROLES.USER ? "rider" : "staff") : null,
    noShow: Boolean(params.isNoShow) && statusNow("no-show"),
    enRoute: statusNow("in-progress"),
    arrived: Boolean(params.isDriverArrival),
    completed: statusNow("completed"),
    // N-59, else N-21 / N-22 / N-25 / N-62 with what changed.
    willCallActivated,
    changes: willCallActivated ? "" : describeTripChanges(before, after),
    prevDriver,
    newDriver,
    driverRemoved: Boolean(prevDriver) && prevDriver !== newDriver,
    driverAssigned: Boolean(newDriver) && newDriver !== prevDriver,
    // QA 12/22 round 6 #9: staff moved it back to Pending Review.
    backToReview:
      STAFF.has(String(params.actor?.role ?? "")) &&
      after.bookingStatus === "pending" &&
      after.isApproved === "pending" &&
      !awaitingApproval(before),
  };
};

/**
 * The rider / current driver that notify() tells about this change (bell row
 * + push and more, from the catalog). The older emitBookingStatus call sends
 * them only the live event then, so one change = one notice per person.
 * Follow-up notices (rating request, GPS flag, schedule conflict) don't count:
 * they don't replace the status notice.
 */
export const coveredByNotify = (params: TripUpdateInput): TripAudience[] => {
  const p = planTripUpdate(params);
  const keys = [
    p.approved && "trip.approved",
    p.rejected && "trip.rejected",
    p.cancelledBy === "rider" && "trip.cancelled_by_rider",
    p.cancelledBy === "staff" && "trip.cancelled_by_staff",
    p.noShow && "trip.no_show",
    p.enRoute && "trip.driver_en_route",
    p.arrived && "trip.driver_arrived",
    p.willCallActivated && "trip.will_call_activated",
    p.changes && "trip.changed",
    p.driverAssigned && "trip.driver_assigned",
    p.backToReview && "trip.back_to_review",
  ].filter((k): k is string => Boolean(k));
  const covered = new Set<TripAudience>();
  for (const key of keys) {
    const channels = NOTIFY_EVENTS[key]?.channels ?? {};
    if (channels.rider?.length) covered.add("rider");
    if (channels.driver?.length) covered.add("driver");
  }
  // Unassigned (no new driver): the rider hears "driver change" from notify.
  if (
    p.driverRemoved &&
    !p.driverAssigned &&
    !p.backToReview &&
    NOTIFY_EVENTS["trip.driver_removed"]?.channels.rider?.length
  ) {
    covered.add("rider");
  }
  return [...covered];
};

/**
 * Urgent alerts that stop being true after this change: the passenger was
 * picked up, a driver was assigned, or the pickup moved. Other urgent alerts
 * stay until staff acknowledge them.
 */
export const outdatedAlerts = (
  before: Record<string, any>,
  after: Record<string, any>,
): string[] => {
  const out = new Set<string>();
  const pickup = ["trip.unassigned_near_pickup", "trip.driver_late", "trip.pickup_missed"];
  if (after.bookingStatus === "trip-started" && before.bookingStatus !== "trip-started") {
    pickup.forEach((k) => out.add(k));
  }
  if (!before.driverId && after.driverId) out.add("trip.unassigned_near_pickup");
  if (before.serviceDate !== after.serviceDate || before.pickupTime !== after.pickupTime) {
    pickup.forEach((k) => out.add(k));
  }
  return [...out];
};

export const noticeTripUpdated = (params: TripUpdateInput & {
  gpsFlags?: string[];
  overridden?: boolean;
  overrideReason?: string;
}) =>
  later("trip updated", async () => {
    if (!plain(params.after)?._id) return;
    const p = planTripUpdate(params);
    const { before, after } = p;
    const id = idOf(after._id);
    const actor = params.actor;
    const actorId = actor?.id;
    const payload = params.payload ?? {};
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const reason =
      [payload.reason, payload.rejectionReason, payload.cancellationReason]
        .map(text)
        .find(Boolean) ?? "";
    // The rider closing their own trip (cancel, "Pay now") is told, as who did it.
    const riderSelf = actorId != null ? { excludeUserIds: [] as unknown[], causedBy: actorId } : { excludeUserIds: [] as unknown[] };

    if (p.approved) {
      await notify("trip.approved", { booking: after, actorId });
    } else if (p.rejected) {
      await notify("trip.rejected", { booking: after, actorId, vars: { reason } });
    }

    if (p.closedNow || p.rejected) {
      // Never blocks the notices below.
      await resolveTripAlerts(
        id,
        p.rejected ? "Trip declined" : `Trip ${String(p.closedNow).replace("trip-", "")}`,
      ).catch((e: Error) => errorLogger.error(`resolveTripAlerts failed: ${e?.message}`));
    }
    // QA 23 Dec 2026: the problem an alert was about is over (history is kept).
    const over = outdatedAlerts(before, after);
    if (over.length && !p.closedNow && !p.rejected) {
      await resolveTripAlerts(id, "No longer applies", over).catch((e: Error) =>
        errorLogger.error(`resolveTripAlerts failed: ${e?.message}`),
      );
    }
    if (p.cancelledBy === "rider") {
      await notify("trip.cancelled_by_rider", { booking: after, ...riderSelf });
    } else if (p.cancelledBy === "staff") {
      await notify("trip.cancelled_by_staff", { booking: after, actorId, vars: { reason } });
    }
    if (p.noShow) {
      await notify("trip.no_show", { booking: after, actorId, vars: { reason: after.noShowReason ?? "" } });
    }
    if (p.enRoute) {
      await notify("trip.driver_en_route", {
        booking: after,
        actorId,
        // Per assignment: after a reassignment the new driver's step is a new notice.
        dedupeKey: `trip.driver_en_route:${id}:${after.assignSeq ?? 0}`,
      });
    }
    if (p.arrived) {
      await notify("trip.driver_arrived", {
        booking: after,
        actorId,
        // Per assignment: after a reassignment the new driver's step is a new notice.
        dedupeKey: `trip.driver_arrived:${id}:${after.assignSeq ?? 0}`,
      });
    }
    // N-91: to the rider, even when the rider closed it ("Pay now").
    if (p.completed) {
      await notify("trip.rating_request", { booking: after, ...riderSelf });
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

    if (p.willCallActivated) {
      await notify("trip.will_call_activated", { booking: after, actorId });
    } else if (p.changes) {
      await notify("trip.changed", {
        booking: after,
        actorId,
        vars: { changes: p.changes },
        dedupeKey: `trip.changed:${id}:${Date.now()}`,
      });
    }

    // N-34 / N-35 (named after the removed driver); N-30 / N-60 for the new one.
    // A reassignment tells the rider and staff once ("driver assigned"); the
    // removed driver still hears that they are off the trip.
    // QA 12/22 round 6 #9: back to Pending Review tells the rider "under
    // review again" (not "driver change"); staff and the removed driver keep
    // the "driver removed" notice.
    if (p.backToReview) {
      await notify("trip.back_to_review", {
        booking: after,
        actorId,
        // Once per move (the save time), so a later move back is told again.
        dedupeKey: `trip.back_to_review:${id}:${new Date(
          ((after as { updatedAt?: unknown }).updatedAt as string) ?? Date.now(),
        ).getTime() || Date.now()}`,
      });
    }
    if (p.driverRemoved) {
      await notify("trip.driver_removed", {
        booking: { ...after, driverId: before.driverId },
        actorId,
        ...(p.driverAssigned
          ? { only: ["driver" as const] }
          : p.backToReview
            ? { only: ["driver" as const, "dispatch" as const, "admin" as const] }
            : {}),
        dedupeKey: `trip.driver_removed:${id}:${p.prevDriver}:${after.assignSeq ?? Date.now()}`,
      });
    }
    if (p.driverAssigned) {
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
      p.prevDriver !== p.newDriver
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
