import { businessToday } from "../../../util/businessTime";

/** The next calendar day after `day` (YYYY-MM-DD). */
const nextDay = (day: string): string => {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return t.toISOString().slice(0, 10);
};

/**
 * Auto-Assign only works on today's and tomorrow's trips (business time zone):
 * never on past trips, never further ahead. `serviceDate` is stored as YYYY-MM-DD,
 * so a string range is exact.
 */
export const autoAssignServiceDateRange = (now = Date.now()) => {
  const today = businessToday(now);
  return { $gte: today, $lte: nextDay(today) };
};
