import config from "../config";

/**
 * Service dates and pickup times are wall-clock values in the business's
 * own time zone, not the server's. A VPS on UTC read "today 10:00" as 10:00
 * UTC (06:00 in Virginia), which broke same-day advance-booking checks.
 */

const isValidTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

export const businessTimeZone = (): string => {
  const zone = config.businessTimeZone;
  return zone && isValidTimeZone(zone) ? zone : "America/New_York";
};

export { isValidTimeZone };

/**
 * Time zone a Funding Source operates in (client 2026-12-14: per program,
 * not hard-coded Virginia). Falls back to the server's business time zone.
 */
export const timeZoneOf = (county?: { timezone?: string | null } | null): string => {
  const zone = county?.timezone?.trim();
  return zone && isValidTimeZone(zone) ? zone : businessTimeZone();
};

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

const partsIn = (zone: string, instant: number): Parts => {
  const values: Record<string, number> = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant))) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return values as unknown as Parts;
};

/** Offset of `zone` from UTC at `instant`, in milliseconds. */
const offsetAt = (zone: string, instant: number) => {
  const p = partsIn(zone, instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant / 1000) * 1000;
};

/**
 * The instant of `day` (YYYY-MM-DD) at `minutes` after midnight, read as wall
 * clock in the business time zone. Null for a malformed day.
 */
export const businessDateTimeToInstant = (
  day: string,
  minutes: number,
  zone = businessTimeZone(),
): number | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match || !Number.isFinite(minutes)) return null;
  const wall = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, minutes);
  // Two passes settle the offset across a daylight-saving change.
  let instant = wall - offsetAt(zone, wall);
  const corrected = wall - offsetAt(zone, instant);
  if (corrected !== instant) instant = corrected;
  return instant;
};

/** Today's date (YYYY-MM-DD) in the business time zone. */
export const businessToday = (now = Date.now(), zone = businessTimeZone()): string => {
  const p = partsIn(zone, now);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
};
