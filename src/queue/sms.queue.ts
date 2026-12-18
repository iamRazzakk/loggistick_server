import { Queue } from "bullmq";
import { bullMQOptions } from "../config/bullMQ.config";

export const SEND_SMS_JOB = "send-sms";

export type SmsJobData = { deliveryId: string; to: string; body: string };

export const smsQueue = new Queue<SmsJobData>("send-sms", {
  ...bullMQOptions,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 10_000 },
    removeOnComplete: { age: 3600, count: 100 },
    removeOnFail: { age: 7 * 24 * 3600 },
  },
});
