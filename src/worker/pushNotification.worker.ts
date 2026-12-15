import { Worker } from "bullmq";
import { connectionBullMQ } from "../config/bullMQ.config";
import { processPushJob } from "../helpers/pushDelivery";
import {
  PushNotificationJobData,
  SEND_PUSH_NOTIFICATION_JOB,
} from "../queue/pushNotification.queue";

// Sending (all devices, invalid-token cleanup, retry of temporary failures):
// see processPushJob.
const pushNotificationWorker = new Worker<PushNotificationJobData>(
  "push-notification",
  async (job) => {
    if (job.name !== SEND_PUSH_NOTIFICATION_JOB) return;
    return processPushJob(job.id, job.data);
  },
  {
    connection: connectionBullMQ,
    concurrency: 5,
  },
);

pushNotificationWorker.on("ready", () => {
  console.log("✅ Push notification worker is ready to process jobs");
});

pushNotificationWorker.on("error", (err) => {
  console.error("❌ Push notification worker error:", err);
});

pushNotificationWorker.on("completed", (job) => {
  console.log(
    `🎉 Push notification job ${job.id?.slice(0, 4)} completed ${new Date().toLocaleString()}`,
  );
});

pushNotificationWorker.on("failed", (job, err) => {
  console.error(
    `❌ Push notification job ${job?.id?.slice(0, 4)} failed: ${err.message}`,
  );
});
