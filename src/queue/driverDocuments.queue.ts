import { Queue } from "bullmq";
import { connectionBullMQ } from "../config/bullMQ.config";
import { DOCUMENTS_QUEUE } from "../app/modules/driverDocuments";

export const driverDocumentsQueue = new Queue(DOCUMENTS_QUEUE, {
  connection: connectionBullMQ,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 60_000 },
    removeOnComplete: { age: 7 * 24 * 3600, count: 30 },
    removeOnFail: { age: 7 * 24 * 3600, count: 30 },
  },
});
