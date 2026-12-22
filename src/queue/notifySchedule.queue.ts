import { Queue } from "bullmq";
import { bullMQOptions } from "../config/bullMQ.config";

export const NOTIFY_SCHEDULE_QUEUE = "notify-schedule";

/** QA-14 timers: trip reminders / alerts, Will Call limit, escalation, hourly tick. */
export const notifyScheduleQueue = new Queue(NOTIFY_SCHEDULE_QUEUE, {
  ...bullMQOptions,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 30_000 },
    removeOnComplete: { age: 24 * 3600, count: 1000 },
    removeOnFail: { age: 7 * 24 * 3600 },
  },
});
