import { QueueOptions } from "bullmq";

const bullMQHost =
  process.env.BULLMQIP || process.env.REDIS_HOST || "localhost";
const bullMQPort = process.env.BULLMQPORT || process.env.REDIS_PORT || 6379;

export const connectionBullMQ: QueueOptions["connection"] = {
  host: bullMQHost,
  port: Number(bullMQPort),
};

/**
 * Key prefix for every queue, worker and queue-events object. BullMQ's
 * default is "bull"; 2026-12-15 an outdated worker (code from before
 * 2026-11-23) was still taking jobs from the "bull" queues on the production
 * Redis, so recurring bookings and bulk assign ran old code. A new prefix
 * means only this build's workers see these jobs.
 */
export const BULLMQ_PREFIX = process.env.BULLMQ_PREFIX || "logiss-v2";

/** Spread into every Queue / Worker / QueueEvents options object. */
export const bullMQOptions = {
  connection: connectionBullMQ,
  prefix: BULLMQ_PREFIX,
};
