/** Dispatch commands that run on the booking worker. */
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../errors/ApiErrors";
import { StatusCodes } from "http-status-codes";
import {
  bookingQueue,
  bookingQueueEvents,
  BULK_ASSIGN_DRIVERS_JOB,
} from "../../../queue/booking.queue";
import type { BulkAssignPayload, BulkAssignResult } from "./booking.bulkAssign";
import { BOOKING_JOB_WAIT_MS } from "./booking.constant";

// Random bulk assign runs on the booking worker (see booking.bulkAssign.ts).
export const bulkAssignDriversInDB = async (
  user: JwtPayload,
  payload: BulkAssignPayload,
) => {
  try {
    await bookingQueueEvents.waitUntilReady();
    const job = await bookingQueue.add(
      BULK_ASSIGN_DRIVERS_JOB,
      { actor: { id: user.id, role: user.role, email: user.email }, payload },
      { attempts: 1 },
    );
    return (await job.waitUntilFinished(
      bookingQueueEvents,
      BOOKING_JOB_WAIT_MS,
    )) as BulkAssignResult;
  } catch (error) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      error instanceof Error ? error.message : "Bulk assign failed",
    );
  }
};
