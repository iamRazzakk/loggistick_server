import { businessToday } from "../../../util/businessTime";

/** The next calendar day after `day` (YYYY-MM-DD). */
const nextDay = (day: string): string => {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return t.toISOString().slice(0, 10);
};

/** The window in words, for messages. */
export const AUTO_ASSIGN_DAYS = "today and tomorrow";

/**
 * Auto-Assign only works on today's and tomorrow's trips (business time zone):
 * never on past trips, never further ahead. `serviceDate` is stored as YYYY-MM-DD,
 * so a string range is exact.
 */
export const autoAssignServiceDateRange = (now = Date.now()) => {
  const today = businessToday(now);
  return { $gte: today, $lte: nextDay(today) };
};

/**
 * The trips Auto-Assign works on. ONE definition for both the worker
 * (booking.bulkAssign) and the button's count (GET /booking/approved?autoAssign=true),
 * so the number on the button is the number the worker assigns.
 */
export const autoAssignBookingFilter = (now = Date.now()): Record<string, unknown> => ({
  isApproved: "approved",
  bookingStatus: { $in: ["confirmed", "assigned"] },
  driverId: { $in: [null] },
  // A Will Call return waits for dispatch to activate it.
  willCallStatus: { $nin: ["awaiting", "requested"] },
  // Only today's and tomorrow's trips (business time zone), never past ones.
  serviceDate: autoAssignServiceDateRange(now),
});
