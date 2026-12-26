import { businessTimeZone } from "./businessTime";

/**
 * Trip times (driver arrived / pickup / drop-off, no-show) are saved as
 * "yyyy-MM-dd HH:mm:ss" in UTC. QA 25 Dec 2026: the zone was never written
 * down, so screens showed 9:08 PM for a 4:08 PM drop-off. Read and write them
 * only through these helpers.
 */
export const tripStampNow = (now: Date = new Date()): string =>
  now.toISOString().slice(0, 19).replace("T", " ");

/** The instant of a saved trip time, or null when it is empty / unreadable. */
export const tripStampInstant = (value: unknown): Date | null => {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const iso = raw.replace(" ", "T");
  const d = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** "12/14/2026, 4:08 PM", with "EST" at the end when `withZone`. */
export const formatInstant = (
  instant: Date | string | null | undefined,
  timeZone: string = businessTimeZone(),
  withZone = false,
): string => {
  if (!instant) return "";
  const d = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "numeric",
    minute: "2-digit",
    ...(withZone ? { timeZoneName: "short" as const } : {}),
  })
    .format(d)
    .replace(/\u202f/g, " ");
};

export const formatTripStamp = (value: unknown, timeZone?: string, withZone = false): string =>
  formatInstant(tripStampInstant(value), timeZone, withZone);
