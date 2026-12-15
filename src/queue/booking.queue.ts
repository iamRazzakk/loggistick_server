import { Queue, QueueEvents } from "bullmq";
import { bullMQOptions } from "../config/bullMQ.config";

export const CREATE_RECURRING_BOOKINGS_JOB = "create-recurring-bookings";
export const BULK_ASSIGN_DRIVERS_JOB = "bulk-assign-drivers";

export const bookingQueue = new Queue("booking", {
  ...bullMQOptions,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: {
      age: 3600,
      count: 100,
    },
    removeOnFail: false,
  },
});

export const bookingQueueEvents = new QueueEvents("booking", {
  ...bullMQOptions,
});
