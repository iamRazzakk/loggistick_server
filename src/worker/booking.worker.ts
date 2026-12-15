import { Job, UnrecoverableError, Worker } from "bullmq";
import { Types } from "mongoose";
import { randomUUID } from "crypto";
import { connectionBullMQ } from "../config/bullMQ.config";
import { Booking } from "../app/modules/booking";
import { bulkAssignDrivers } from "../app/modules/booking/jobs";
import {
  BULK_ASSIGN_DRIVERS_JOB,
  CREATE_RECURRING_BOOKINGS_JOB,
} from "../queue/booking.queue";

const CHUNK_SIZE = 100;

const failOnce = (message: string): never => {
  throw new UnrecoverableError(message);
};

const rollbackBatch = async (recurringBatchId?: string) => {
  if (!recurringBatchId) return;
  await Booking.deleteMany({ recurringBatchId });
};

const createRecurringBookings = async (job: Job) => {
  const { payload, dates, returnLeg, returnDayOffset } = job.data as {
    payload?: Record<string, any>;
    dates?: string[];
    /** Round trip: the return leg for every date (see createBookingIntoDB). */
    returnLeg?: Record<string, any>;
    returnDayOffset?: number;
  };
  const recurringBatchId = payload?.recurringBatchId as string | undefined;

  try {
    if (!payload) {
      throw new UnrecoverableError(
        "Booking data is missing. Please try again.",
      );
    }

    if (!Array.isArray(dates) || dates.length === 0) {
      throw new UnrecoverableError(
        "No booking dates found for the selected days and date range.",
      );
    }

    /**
     * PREVIOUS IMPLEMENTATION
     * new Types.ObjectId(payload.payerSource) || null
     * ObjectId is always truthy, and ObjectId(null) throws.
     * appointmentTime was copied as-is, which is still correct:
     * each occurrence changes serviceDate only.
     */
    const toDoc = (src: Record<string, any>, date: string) => ({
      ...src,
      serviceDate: date,
      bookingStatus: src.bookingStatus ?? "pending",
      recurringBatchId,
      userId: new Types.ObjectId(src.userId),
      mobilityRequirements: new Types.ObjectId(src.mobilityRequirements),
      payerSource: src.payerSource ? new Types.ObjectId(src.payerSource) : undefined,
      countyId: src.countyId ? new Types.ObjectId(String(src.countyId)) : undefined,
      driverId: src.driverId ? new Types.ObjectId(src.driverId) : undefined,
    });
    const shift = (day: string, n = 0) =>
      n ? new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10) : day;
    // One trip per date; a round trip is two linked trips per date (the
    // return `returnDayOffset` days later, e.g. 10 PM out, 8 AM next day back).
    const bookings = dates.flatMap((date) => {
      if (!returnLeg) return [toDoc(payload, date)];
      const outId = new Types.ObjectId();
      const retId = new Types.ObjectId();
      const reservationId = randomUUID();
      return [
        { ...toDoc(payload, date), _id: outId, reservationId, legRole: "outbound", linkedLegId: retId },
        {
          ...toDoc(returnLeg, shift(date, returnDayOffset ?? 0)),
          _id: retId,
          reservationId,
          legRole: "return",
          linkedLegId: outId,
        },
      ];
    });

    const created = [];
    for (let i = 0; i < bookings.length; i += CHUNK_SIZE) {
      const state = await job.getState();
      if (state !== "active") {
        await rollbackBatch(recurringBatchId);
        failOnce("Recurring booking creation was cancelled. Please try again.");
      }

      const chunk = bookings.slice(i, i + CHUNK_SIZE);
      const inserted = await Booking.insertMany(chunk, { ordered: true });
      created.push(...inserted);
    }

    return created;
  } catch (error) {
    try {
      await rollbackBatch(recurringBatchId);
    } catch (rollbackError) {
      console.error("❌ Failed to rollback recurring bookings:", rollbackError);
    }

    if (error instanceof UnrecoverableError) {
      throw error;
    }

    throw error;
  }
};

const bookingWorker = new Worker(
  "booking",
  async (job) => {
    if (job.name === BULK_ASSIGN_DRIVERS_JOB) {
      const { actor, payload } = job.data;
      return bulkAssignDrivers(actor, payload ?? {});
    }
    if (job.name !== CREATE_RECURRING_BOOKINGS_JOB) {
      failOnce("Unknown booking job.");
    }
    return createRecurringBookings(job);
  },
  {
    connection: connectionBullMQ,
    concurrency: 5,
  },
);

bookingWorker.on("ready", () => {
  console.log("✅ Booking worker is ready to process jobs");
});

bookingWorker.on("error", (err) => {
  console.error("❌ Booking worker error:", err);
});

bookingWorker.on("completed", (job) => {
  console.log(
    `🎉 Job ${job.id?.slice(0, 4)} has been completed ${new Date().toLocaleString()}`,
  );
});

bookingWorker.on("failed", (job, err) => {
  console.error(
    `❌ Job ${job?.id?.slice(0, 4)} has failed with error: ${err.message}`,
  );
});
