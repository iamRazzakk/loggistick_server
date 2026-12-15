import { UnrecoverableError, Worker } from "bullmq";
import { connectionBullMQ } from "../config/bullMQ.config";
import {
  DOCUMENTS_QUEUE,
  DOCUMENTS_SCHEDULER_ID,
  EXPIRY_CHECK_EVERY_MS,
  EXPIRY_CHECK_JOB,
} from "../app/modules/driverDocuments";
import { runExpiryCheck } from "../app/modules/driverDocuments/jobs";
import { driverDocumentsQueue } from "../queue/driverDocuments.queue";

// QA-13: once a day, remind drivers and Admin about expiring documents.
// Upsert is idempotent, and each reminder is claimed once in the database,
// so several server instances never send it twice.
driverDocumentsQueue
  .upsertJobScheduler(
    DOCUMENTS_SCHEDULER_ID,
    { every: EXPIRY_CHECK_EVERY_MS },
    { name: EXPIRY_CHECK_JOB, data: {} },
  )
  .catch((err) => console.error("❌ Document expiry schedule failed:", err?.message));

const driverDocumentsWorker = new Worker(
  DOCUMENTS_QUEUE,
  async (job) => {
    if (job.name !== EXPIRY_CHECK_JOB) throw new UnrecoverableError("Unknown driver documents job.");
    return runExpiryCheck();
  },
  { connection: connectionBullMQ, concurrency: 1 },
);

driverDocumentsWorker.on("ready", () => console.log("✅ Driver documents worker is ready to process jobs"));
driverDocumentsWorker.on("error", (err) => console.error("❌ Driver documents worker error:", err));
driverDocumentsWorker.on("failed", (job, err) =>
  console.error(`❌ Document expiry check ${job?.id} failed: ${err.message}`),
);
