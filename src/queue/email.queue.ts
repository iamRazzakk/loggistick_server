import { Queue } from "bullmq";
import { bullMQOptions } from "../config/bullMQ.config";

export const emailQueue = new Queue("send-email", {
    ...bullMQOptions,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: {
        age: 3600, // Keep completed jobs for 1 hour
        count: 100, // Keep last 100 completed jobs
      },
      removeOnFail: false,
    },
  });

  export const reportAssignedQueue = new Queue("report-assigned", {
    ...bullMQOptions,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: {
        age: 3600, // Keep completed jobs for 1 hour
        count: 100, // Keep last 100 completed jobs
      },
      removeOnFail: false,
    },
  });