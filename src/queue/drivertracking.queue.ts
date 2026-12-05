import { Queue } from "bullmq";
import { connectionBullMQ } from "../config/bullMQ.config";
import { DRIVER_TRACKING_QUEUE } from "../app/modules/drivertracking";

export { DRIVER_TRACKING_QUEUE };

export const driverTrackingQueue = new Queue(DRIVER_TRACKING_QUEUE, {
  connection: connectionBullMQ,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: { age: 3600, count: 50 },
    removeOnFail: { age: 24 * 3600, count: 50 },
  },
});
