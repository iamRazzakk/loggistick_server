import { UnrecoverableError, Worker } from "bullmq";
import { connectionBullMQ } from "../config/bullMQ.config";
import {
  DRIVER_TRACKING_QUEUE,
  DRIVER_TRACKING_SCHEDULER_ID,
  FLUSH_DRIVER_TRACKING_JOB,
  TRACKING_FLUSH_EVERY_MS,
} from "../app/modules/drivertracking";
import { flushTrackingToDB } from "../app/modules/drivertracking/jobs";
import { driverTrackingQueue } from "../queue/drivertracking.queue";

// One flush for all drivers every 5 minutes. Upsert is idempotent, so every
// server instance can register it on start without creating duplicates.
driverTrackingQueue
  .upsertJobScheduler(
    DRIVER_TRACKING_SCHEDULER_ID,
    { every: TRACKING_FLUSH_EVERY_MS },
    { name: FLUSH_DRIVER_TRACKING_JOB, data: {} },
  )
  .catch((err) =>
    console.error("❌ Driver tracking flush schedule failed:", err?.message),
  );

const driverTrackingWorker = new Worker(
  DRIVER_TRACKING_QUEUE,
  async (job) => {
    if (job.name !== FLUSH_DRIVER_TRACKING_JOB) {
      throw new UnrecoverableError("Unknown driver tracking job.");
    }
    return flushTrackingToDB();
  },
  {
    connection: connectionBullMQ,
    concurrency: 1,
  },
);

driverTrackingWorker.on("ready", () => {
  console.log("✅ Driver tracking worker is ready to process jobs");
});

driverTrackingWorker.on("error", (err) => {
  console.error("❌ Driver tracking worker error:", err);
});

driverTrackingWorker.on("failed", (job, err) => {
  console.error(`❌ Driver tracking flush ${job?.id} failed: ${err.message}`);
});
