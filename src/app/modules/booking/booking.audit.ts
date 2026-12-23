/**
 * Trip audit trail: the channel a booking came from (set once, at create)
 * and one entry per action: who, role, channel, when, what changed, why.
 * Written by the server only; clients can never send these fields.
 */
import { Types } from "mongoose";
import { JwtPayload } from "jsonwebtoken";
import { USER_ROLES } from "../../../enums/user";
import { User } from "../user";
import { logger } from "../../../shared/logger";
import { Booking } from "./booking.model";
import { auditPaymentValue } from "./pricing/paymentLabel";
import { Mobility } from "../serviceAndTariff";

export { BOOKING_CHANNELS, type BookingChannel } from "./booking.channel";
import type { BookingChannel } from "./booking.channel";

/** How each channel reads in the trail. */
export const CHANNEL_LABELS: Record<BookingChannel, string> = {
  customer_app: "Customer App",
  dispatcher_portal: "Dispatcher Portal",
  admin_dashboard: "Admin Dashboard",
  driver_app: "Driver App",
  facility_portal: "Facility Portal",
  website: "Website",
  external_api: "External API",
  system: "System",
};

/**
 * Channel of the person acting. Taken from the signed-in role, never from
 * the request body: a rider is the Customer App, a dispatcher the Dispatcher
 * Portal, an admin the Admin Dashboard, a driver the Driver App.
 * (Facility portal / website / external API get their own value when those
 * clients exist; nothing sends them today.)
 */
export const channelForRole = (role?: string): BookingChannel => {
  switch (role) {
    case USER_ROLES.USER:
      return "customer_app";
    case USER_ROLES.DISPATCHER:
      return "dispatcher_portal";
    case USER_ROLES.SUPER_ADMIN:
      return "admin_dashboard";
    case USER_ROLES.DRIVER:
      return "driver_app";
    default:
      return "system";
  }
};

export type { AuditChange, BookingAuditEntry } from "./booking.channel";
import type { AuditChange, BookingAuditEntry } from "./booking.channel";

/** Name snapshot, so the trail still reads right if the user is renamed. */
const actorName = async (userId?: string) => {
  if (!userId || !Types.ObjectId.isValid(userId)) return undefined;
  try {
    const u = (await User.findById(userId).select("name firstName lastName").lean()) as
      | { name?: string; firstName?: string; lastName?: string }
      | null;
    const full = [u?.firstName, u?.lastName].filter(Boolean).join(" ").trim();
    return (u?.name || full || undefined)?.slice(0, 120);
  } catch {
    return undefined;
  }
};

export const buildAuditEntry = async (
  user: JwtPayload | { id?: unknown; role?: string } | undefined,
  action: string,
  summary: string,
  extra: { changes?: AuditChange[]; reason?: string; role?: string; note?: string } = {},
): Promise<BookingAuditEntry> => {
  const role = extra.role ?? (user?.role as string | undefined);
  const reason = extra.reason?.trim();
  return {
    at: new Date(),
    by: user?.id && Types.ObjectId.isValid(String(user.id))
      ? new Types.ObjectId(String(user.id))
      : undefined,
    role,
    name: await actorName(user?.id ? String(user.id) : undefined),
    channel: channelForRole(role),
    action,
    summary,
    ...(extra.changes?.length ? { changes: extra.changes.slice(0, 40) } : {}),
    ...(reason ? { reason: reason.slice(0, 1000) } : {}),
    ...(extra.note?.trim() ? { note: extra.note.trim().slice(0, 500) } : {}),
  };
};

/** Adds entries to bookings' trails. Never fails the caller's request. */
export const pushAudit = async (
  bookingIds: string | string[],
  entry: BookingAuditEntry,
) => {
  const ids = (Array.isArray(bookingIds) ? bookingIds : [bookingIds]).filter(Boolean);
  if (!ids.length) return;
  try {
    await Booking.updateMany(
      { _id: { $in: ids } },
      { $push: { auditTrail: entry } },
    );
  } catch (error) {
    logger.error(`Audit trail write failed for ${ids.join(",")}: ${String(error)}`);
  }
};

const STATUS_WORDS: Record<string, string> = {
  pending: "Pending Review",
  confirmed: "Confirmed",
  assigned: "Assigned",
  "in-progress": "En route to pickup",
  "trip-started": "Passenger picked up",
  "trip-completed": "Dropped off",
  completed: "Completed",
  cancelled: "Cancelled",
  "no-show": "No-show",
};
const statusWord = (s?: string) => STATUS_WORDS[s ?? ""] ?? s ?? "unknown";

/**
 * Still waiting for approval (Pending Review): only such a trip can be
 * declined ("rejected"). Closing any other trip is a cancel. A trip set back
 * to Pending Review may still carry isApproved "approved" (older records).
 */
export const awaitingApproval = (
  b: { isApproved?: unknown; bookingStatus?: unknown } | null | undefined,
) =>
  b?.isApproved === "pending" ||
  (b?.bookingStatus === "pending" && b?.isApproved !== "rejected");

/**
 * What one update did, in words. `before`/`after` are the booking before and
 * after the save; the most important change names the action.
 */
export const describeUpdate = (
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  opts: { isDriverArrival?: boolean; driverName?: string } = {},
): { action: string; summary: string } => {
  const str = (v: unknown) => (v == null ? "" : String(v));
  if (str(before.isApproved) !== str(after.isApproved)) {
    if (after.isApproved === "approved")
      return { action: "approved", summary: "Trip approved (Ready to Assign)" };
    // Only a pending trip is rejected; an approved one is being cancelled
    // (the status check below names it).
    if (after.isApproved === "rejected" && awaitingApproval(before))
      return { action: "rejected", summary: "Trip rejected" };
  }
  const driverBefore = str(before.driverId);
  const driverAfter = str(after.driverId);
  if (driverBefore !== driverAfter) {
    if (!driverAfter) return { action: "unassigned", summary: "Driver removed from the trip" };
    const who = opts.driverName ? ` to ${opts.driverName}` : "";
    return driverBefore
      ? { action: "reassigned", summary: `Reassigned${who}` }
      : { action: "assigned", summary: `Assigned${who}` };
  }
  if (str(before.bookingStatus) !== str(after.bookingStatus)) {
    const status = str(after.bookingStatus);
    if (status === "confirmed" && opts.isDriverArrival)
      return { action: "arrived", summary: "Driver arrived at pickup" };
    return {
      action: `status:${status}`,
      summary: `Status: ${statusWord(str(before.bookingStatus))} → ${statusWord(status)}`,
    };
  }
  if (str(before.paymentStatus) !== str(after.paymentStatus)) {
    return {
      action: "payment",
      // Client 23 Dec: a $0 trip reads "nothing owed", never "paid".
      summary: `Payment: ${str(auditPaymentValue(before.paymentStatus, before)) || "none"} → ${str(auditPaymentValue(after.paymentStatus, after))}`,
    };
  }
  return { action: "edited", summary: "Trip details edited" };
};

/**
 * Trail "what changed" lines from before/after diffs. A paymentStatus "paid"
 * on a $0 trip is written as "nothing owed" (client 23 Dec 2026).
 */
export const toAuditChanges = (
  changes: { field: string; before?: unknown; after?: unknown }[],
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): AuditChange[] =>
  changes.map((c) =>
    c.field === "paymentStatus"
      ? {
          field: c.field,
          from: auditPaymentValue(c.before, before),
          to: auditPaymentValue(c.after, after),
        }
      : { field: c.field, from: c.before, to: c.after },
  );

/**
 * QA round 8 (P0): a mobility change reads "Ambulatory -> Wheelchair" in the
 * trail, not two ids. An id that can't be looked up is kept as it is.
 */
export const withMobilityNames = async (changes: AuditChange[]): Promise<AuditChange[]> => {
  const i = changes.findIndex((c) => c.field === "mobilityRequirements");
  if (i < 0) return changes;
  const c = changes[i];
  const ids = [c.from, c.to]
    .map((v) => (v == null ? "" : String(v)))
    .filter((v) => Types.ObjectId.isValid(v));
  if (!ids.length) return changes;
  try {
    const rows = (await Mobility.find({ _id: { $in: ids } }).select("name").lean()) as unknown as {
      _id: unknown;
      name?: string;
    }[];
    const names = new Map(rows.map((r) => [String(r._id), r.name]));
    const named = (v: unknown) => (v == null ? v : (names.get(String(v)) ?? v));
    const out = [...changes];
    out[i] = { ...c, from: named(c.from), to: named(c.to) };
    return out;
  } catch (error) {
    logger.error(`Audit mobility names failed: ${String(error)}`);
    return changes;
  }
};

/** Fields the trail lists as "what changed" (not every internal field). */
export const AUDITED_FIELDS = [
  "serviceDate",
  "pickupTime",
  "appointmentTime",
  "returnTime",
  "pickupAddress",
  "dropOffAddress",
  "stopAddressText",
  "pickupLocation",
  "dropOffLocation",
  "tripReason",
  "tripType",
  "passengerSeats",
  "mobilityRequirements",
  "countyId",
  "payerSource",
  "driverId",
  "bookingStatus",
  "isApproved",
  "paymentStatus",
  "tripNote",
  "internalPrivateNote",
  "noShowReason",
  "cancellationReason",
] as const;
