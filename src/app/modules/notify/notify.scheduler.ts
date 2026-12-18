/**
 * QA-14 time-based notices on one BullMQ queue ("notify-schedule"):
 *  - trip timers (reminders, no driver yet, driver late, pickup missed), keyed by
 *    trip + pickup date/time: a changed or cancelled trip simply doesn't match
 *    any more when the job runs, so stale reminders are never sent;
 *  - Will Call response limit (N-61);
 *  - escalation of urgent staff notices nobody acknowledged;
 *  - an hourly tick for daily jobs (summary, end of day, expiries, payments).
 *
 * Jobs re-check the record when they run; scheduling never throws.
 */
import { NOTIFY_SCHEDULE_QUEUE, notifyScheduleQueue } from "../../../queue/notifySchedule.queue";
import { businessDateTimeToInstant, businessTimeZone } from "../../../util/businessTime";
import { logger } from "../../../shared/logger";
import { getNotifySettings, willCallLimitFor } from "./notify.settings";

export { NOTIFY_SCHEDULE_QUEUE, notifyScheduleQueue };

export const TRIP_TIMERS = ["reminder_day", "reminder_hour", "unassigned", "late", "missed"] as const;
export type TripTimer = (typeof TRIP_TIMERS)[number];

export type TripTimerJob = { kind: TripTimer; bookingId: string; rev: string };
export type EscalationJob = { dedupeKey: string; label: string; minutes: number; entityType?: string; entityId?: string; details?: string };
export type WillCallJob = { bookingId: string; requestedAt: string; minutes: number };

/** "10:30 AM", "10:30am", "22:05" -> minutes after midnight, else null. */
export const clockMinutes = (raw?: string | null) => {
  const m = /^\s*(\d{1,2}):(\d{2})\s*([ap]\.?m\.?)?\s*$/i.exec(String(raw ?? ""));
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const ap = m[3]?.toLowerCase().replace(/\./g, "");
  if (min > 59 || h > 23 || (ap && (h < 1 || h > 12))) return null;
  if (ap === "pm" && h !== 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  return h * 60 + min;
};

/** Pickup instant of a trip in the business time zone, or null. */
export const pickupInstant = (serviceDate?: string, pickupTime?: string) => {
  const minutes = clockMinutes(pickupTime);
  if (!serviceDate || minutes == null) return null;
  return businessDateTimeToInstant(serviceDate, minutes, businessTimeZone());
};

/** Same date and time = same revision. Job ids can't contain ":". */
export const tripRev = (b: { serviceDate?: string; pickupTime?: string }) =>
  `${b.serviceDate ?? ""}T${(b.pickupTime ?? "").replace(/[^0-9APMapm]/g, "")}`;

type TripLike = { _id: unknown; serviceDate?: string; pickupTime?: string; bookingStatus?: string };

const CLOSED = new Set(["cancelled", "completed", "trip-completed", "no-show"]);

/**
 * (Re)plans the timers of a trip after it was created or its date, time,
 * driver or status changed. Old jobs of an earlier time stay queued but are
 * dropped when they run (rev no longer matches).
 */
export const scheduleTripTimers = async (booking: TripLike) => {
  try {
    if (!booking?._id || CLOSED.has(String(booking.bookingStatus ?? ""))) return 0;
    const pickup = pickupInstant(booking.serviceDate, booking.pickupTime);
    if (pickup == null) return 0;
    const t = (await getNotifySettings()).timing;
    const now = Date.now();
    const id = String(booking._id);
    const rev = tripRev(booking);
    const at: Record<TripTimer, number | null> = {
      reminder_day: t.reminderDayBeforeHours ? pickup - t.reminderDayBeforeHours * 3_600_000 : null,
      reminder_hour: t.reminderHourBeforeMinutes ? pickup - t.reminderHourBeforeMinutes * 60_000 : null,
      unassigned: t.unassignedMinutesBeforePickup ? pickup - t.unassignedMinutesBeforePickup * 60_000 : null,
      late: t.driverLateMinutes ? pickup + t.driverLateMinutes * 60_000 : null,
      missed: t.missedWindowMinutes ? pickup + t.missedWindowMinutes * 60_000 : null,
    };
    let added = 0;
    for (const kind of TRIP_TIMERS) {
      const when = at[kind];
      // A reminder whose time already passed is not sent late.
      if (when == null || when <= now) continue;
      await notifyScheduleQueue.add(
        "trip-timer",
        { kind, bookingId: id, rev } satisfies TripTimerJob,
        { jobId: `trip_${kind}_${id}_${rev}`, delay: when - now },
      );
      added += 1;
    }
    return added;
  } catch (error) {
    logger.error(`Trip timers not scheduled: ${(error as Error)?.message}`);
    return 0;
  }
};

/** N-61: alert if a requested Will Call return still has no driver in time. */
export const scheduleWillCallLimit = async (booking: { _id: unknown; countyId?: unknown }, requestedAt = new Date()) => {
  try {
    const settings = await getNotifySettings();
    const minutes = willCallLimitFor(settings, booking.countyId);
    // Warn when 80 % of the limit has passed ("near" the limit).
    const delay = Math.max(1, Math.round(minutes * 0.8)) * 60_000;
    await notifyScheduleQueue.add(
      "will-call-limit",
      { bookingId: String(booking._id), requestedAt: requestedAt.toISOString(), minutes } satisfies WillCallJob,
      { jobId: `willcall_${String(booking._id)}_${requestedAt.getTime()}`, delay },
    );
  } catch (error) {
    logger.error(`Will Call limit not scheduled: ${(error as Error)?.message}`);
  }
};

/** Urgent notice: escalate to admins if nobody acknowledged it in time. */
export const scheduleEscalation = async (
  dedupeKey: string,
  label: string,
  minutes: number,
  extra: { entityType?: string; entityId?: string; details?: string } = {},
) => {
  if (!minutes) return;
  try {
    await notifyScheduleQueue.add(
      "escalate",
      { dedupeKey, label, minutes, ...extra } satisfies EscalationJob,
      { jobId: `esc_${dedupeKey.replace(/:/g, "_")}`, delay: minutes * 60_000 },
    );
  } catch (error) {
    logger.error(`Escalation not scheduled: ${(error as Error)?.message}`);
  }
};

/** Hourly tick (business time zone) that runs the daily jobs at their hour. */
export const startNotifyTick = async () => {
  try {
    await notifyScheduleQueue.upsertJobScheduler(
      "notify-hourly",
      { pattern: "5 * * * *", tz: businessTimeZone() },
      { name: "hourly-tick", data: {} },
    );
  } catch (error) {
    logger.error(`Notify hourly tick not started: ${(error as Error)?.message}`);
  }
};
