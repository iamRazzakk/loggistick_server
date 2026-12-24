/**
 * "GPS Mileage" of a finished trip (QA 23 Dec 2026, billing): the miles driven
 * from pickup to drop-off. For comparison and reports only; it never re-prices
 * a trip. The phone uploads its points every few minutes (later when it was
 * offline), so the track is read a while after drop-off, and once more.
 */
import { notifyScheduleQueue } from "../../../queue/notifySchedule.queue";
import { logger } from "../../../shared/logger";
import { gpsMilesBetween } from "../drivertracking";
import { Booking } from "./booking.model";

export const GPS_MILEAGE_JOB = "trip-gps-mileage";
const FIRST_READ_MS = 15 * 60 * 1000;
const SECOND_READ_MS = 6 * 60 * 60 * 1000;

type Job = { bookingId: string; retry?: boolean };

/** Never throws: a queue problem must not stop the driver. */
export const scheduleGpsMileage = async (bookingId: string, retry = false) => {
  try {
    await notifyScheduleQueue.add(GPS_MILEAGE_JOB, { bookingId, retry } satisfies Job, {
      delay: retry ? SECOND_READ_MS : FIRST_READ_MS,
    });
  } catch (error) {
    logger.error(`GPS mileage not scheduled for ${bookingId}: ${(error as Error)?.message}`);
  }
};

/** Trip times are saved as "yyyy-MM-dd HH:mm:ss" in the server's time zone. */
const instant = (value: unknown) => new Date(String(value ?? "").replace(" ", "T")).getTime();

export const recordGpsMileage = async ({ bookingId, retry }: Job) => {
  const trip = await Booking.findById(bookingId)
    .select("driverId driverPicupAt driverDropOffAt")
    .lean();
  if (!trip?.driverId || !trip.driverPicupAt || !trip.driverDropOffAt) return null;
  const result = await gpsMilesBetween(
    String(trip.driverId),
    instant(trip.driverPicupAt),
    instant(trip.driverDropOffAt),
  );
  // Only for the times that were measured: a correction schedules its own read.
  await Booking.updateOne(
    {
      _id: trip._id,
      driverId: trip.driverId,
      driverPicupAt: trip.driverPicupAt,
      driverDropOffAt: trip.driverDropOffAt,
    },
    result.miles == null
      ? { $set: { gpsMileageNote: result.note }, $unset: { actualGpsMileage: 1 } }
      : { $set: { actualGpsMileage: result.miles }, $unset: { gpsMileageNote: 1 } },
  );
  if (result.miles == null && !retry) await scheduleGpsMileage(bookingId, true);
  return result;
};
