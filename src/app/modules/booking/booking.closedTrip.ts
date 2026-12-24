/**
 * Client decision 23 Dec 2026 (closed trips): "Regular dispatchers should
 * only be permitted to edit notes. However, authorized administrators should
 * retain the ability to make necessary corrections for operational, billing
 * and reporting purposes, subject to a mandatory reason and a complete audit
 * trail."
 *
 * - Closed = completed, cancelled, no-show, or declined (isApproved
 *   "rejected"). The dashboard has the same rule (utils/closedTrip.ts).
 * - Notes = tripNote (driver instructions) and internalPrivateNote.
 * - DISPATCHER: notes only; any other change is refused (403).
 * - SUPER_ADMIN: any change, with `correctionReason` (>= 5 characters, 400
 *   without). The reason goes on the trip's audit entry with every change.
 * - Cancelled / no-show -> completed ("Complete manually") stays as before
 *   for all staff: it is a status action, not a correction of details. See
 *   booking.manualComplete.ts for its driver, date and fare rules.
 */
import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { formatTripNumber } from "../../../util/tripNumber";

/** Final statuses: nothing more happens on such a trip. */
export const CLOSED_TRIP_STATUSES = ["completed", "cancelled", "no-show"] as const;

/**
 * Money fields a correction lists in its audit entry when they change
 * (QA round 7 P2a): co-pay, payer charge (FS share), total.
 */
export const FARE_AUDIT_FIELDS = [
  "passengerCoPay",
  "organizationContribution",
  "totalPrice",
] as const;

/** Fields any staff member may change on a closed trip. */
export const CLOSED_TRIP_NOTE_FIELDS = ["tripNote", "internalPrivateNote"] as const;

/** Roles that may correct other fields of a closed trip (with a reason). */
export const CLOSED_TRIP_CORRECTION_ROLES: readonly string[] = [USER_ROLES.SUPER_ADMIN];

export const CORRECTION_REASON_MIN = 5;
export const CORRECTION_REASON_MAX = 1000;

/** Request flags that are not trip data (never compared). */
const NOT_TRIP_DATA = new Set(["adminOverride", "adminOverrideReason", "correctionReason"]);

/** Statuses "Complete manually" starts from (cancelled / no-show -> completed). */
const MANUAL_COMPLETE_FROM = new Set(["cancelled", "no-show"]);

type TripLike = { bookingStatus?: unknown; isApproved?: unknown };

/**
 * "Complete manually": staff set a cancelled or no-show trip (not a declined
 * one) to completed. QA 23 Dec retest: refused before, because the completed
 * path only collects the co-pay of a dropped-off ("trip-completed") trip.
 */
export const isManualComplete = (
  existing: TripLike | null | undefined,
  payload: { bookingStatus?: unknown },
): boolean =>
  Boolean(existing) &&
  payload.bookingStatus === "completed" &&
  MANUAL_COMPLETE_FROM.has(String(existing?.bookingStatus ?? "")) &&
  existing?.isApproved !== "rejected";

/**
 * A declined trip was never approved and a completed one is already done:
 * neither can be set to completed (400, with the trip number). Other moves to
 * completed are checked where they run.
 */
export const assertCanSetCompleted = (
  existing: TripLike & { _id?: unknown },
  payload: { bookingStatus?: unknown },
): void => {
  if (payload.bookingStatus !== "completed") return;
  const trip = `#${formatTripNumber(existing._id)}`;
  if (existing.isApproved === "rejected") {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `${trip} was declined, so it can't be completed.`,
    );
  }
  if (existing.bookingStatus === "completed") {
    throw new ApiError(StatusCodes.BAD_REQUEST, `${trip} is already completed.`);
  }
};

export const isClosedTrip = (b: TripLike | null | undefined): boolean =>
  Boolean(b) &&
  ((CLOSED_TRIP_STATUSES as readonly string[]).includes(String(b?.bookingStatus ?? "")) ||
    b?.isApproved === "rejected");

/** Comparable form: ids as strings, empty as null. */
const norm = (v: unknown): unknown => {
  if (v == null || v === "") return null;
  if (v instanceof Types.ObjectId) return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(norm);
  if (typeof v === "object") {
    const id = (v as { _id?: unknown })._id;
    if (id != null) return String(id);
  }
  return v;
};

/** Payload keys whose value differs from the trip as saved. */
export const changedTripFields = (
  existing: Record<string, unknown>,
  payload: Record<string, unknown>,
): string[] =>
  Object.keys(payload).filter(
    (key) =>
      !NOT_TRIP_DATA.has(key) &&
      payload[key] !== undefined &&
      JSON.stringify(norm(payload[key])) !== JSON.stringify(norm(existing[key])),
  );

export type ClosedTripEdit = {
  /** Every changed field (notes included). */
  fields: string[];
  /** An admin correction (a non-note field changed): `reason` is set. */
  correction: boolean;
  reason?: string;
};

/**
 * Checks a staff edit of a closed trip. Returns null for an open trip (no
 * rule). Throws 403 (dispatcher, non-note field) or 400 (admin, no reason).
 */
export const assertClosedTripEdit = (
  existing: Record<string, unknown> & TripLike & { _id?: unknown },
  payload: Record<string, unknown>,
  role: string | undefined,
  correctionReason: unknown,
): ClosedTripEdit | null => {
  if (!isClosedTrip(existing)) return null;
  const fields = changedTripFields(existing, payload);
  const manualComplete = isManualComplete(existing, payload);
  const restricted = fields.filter(
    (f) =>
      !(CLOSED_TRIP_NOTE_FIELDS as readonly string[]).includes(f) &&
      !(manualComplete && f === "bookingStatus"),
  );
  if (!restricted.length) return { fields, correction: false };

  const trip = `#${formatTripNumber(existing._id)}`;
  if (!CLOSED_TRIP_CORRECTION_ROLES.includes(String(role))) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      `${trip} is closed: dispatchers can only edit its notes. Ask an administrator to correct other details.`,
    );
  }
  const reason = typeof correctionReason === "string" ? correctionReason.trim() : "";
  if (reason.length < CORRECTION_REASON_MIN) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `${trip} is closed: enter a reason for the correction (at least ${CORRECTION_REASON_MIN} characters).`,
    );
  }
  return { fields, correction: true, reason: reason.slice(0, CORRECTION_REASON_MAX) };
};
