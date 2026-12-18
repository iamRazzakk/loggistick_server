/**
 * QA-14 workers: scheduled notices (trip timers, Will Call limit, escalation,
 * hourly daily-jobs tick) and text messages.
 */
import { Worker } from "bullmq";
import { bullMQOptions } from "../config/bullMQ.config";
import { SmsJobData } from "../queue/sms.queue";
import { SmsError, sendSms } from "../services/sms.service";
import {
  NOTIFY_SCHEDULE_QUEUE,
  markDelivery,
  processEscalation,
  processHourlyTick,
  processTripTimer,
  processWillCallLimit,
  startNotifyTick,
} from "../app/modules/notify";
import { logger } from "../shared/logger";

const scheduleWorker = new Worker(
  NOTIFY_SCHEDULE_QUEUE,
  async (job) => {
    switch (job.name) {
      case "trip-timer":
        return processTripTimer(job.data);
      case "will-call-limit":
        return processWillCallLimit(job.data);
      case "escalate":
        return processEscalation(job.data);
      case "hourly-tick":
        return processHourlyTick();
      default:
        return null;
    }
  },
  { ...bullMQOptions, concurrency: 5 },
);

scheduleWorker.on("ready", () => {
  console.log("✅ Notify schedule worker is ready");
  void startNotifyTick();
});
scheduleWorker.on("failed", (job, err) => {
  logger.error(`notify job ${job?.name} failed: ${err.message}`);
});

const smsWorker = new Worker<SmsJobData>(
  "send-sms",
  async (job) => {
    try {
      const { id } = await sendSms(job.data.to, job.data.body);
      await markDelivery(job.data.deliveryId, "sent", { providerId: id });
    } catch (error) {
      const e = error as SmsError;
      const last = (job.attemptsMade ?? 0) + 1 >= (job.opts.attempts ?? 1);
      if (e?.name === "SmsError" && !e.retryable) {
        await markDelivery(job.data.deliveryId, e.code === "not_configured" ? "skipped" : "failed", { reason: e.code });
        return;
      }
      if (last) await markDelivery(job.data.deliveryId, "failed", { reason: e?.code ?? e?.name ?? "Error" });
      throw error;
    }
  },
  { ...bullMQOptions, concurrency: 5 },
);

smsWorker.on("ready", () => console.log("✅ SMS worker is ready"));
smsWorker.on("failed", (job, err) => logger.error(`sms job ${job?.id} failed: ${err.message}`));
