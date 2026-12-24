/**
 * QA-14 workers: scheduled notices (trip timers, Will Call limit, escalation,
 * hourly daily-jobs tick), staff dashboard fan-out and text messages.
 */
import { Worker } from "bullmq";
import { bullMQOptions } from "../config/bullMQ.config";
import { SmsJobData } from "../queue/sms.queue";
import { SmsError, sendSms } from "../services/sms.service";
import { notifyScheduleQueue } from "../queue/notifySchedule.queue";
import {
  NOTIFY_SCHEDULE_QUEUE,
  StaffFanOutJob,
  markDelivery,
  processEscalation,
  processHourlyTick,
  processStaffFanOut,
  processTripTimer,
  processWillCallLimit,
  startNotifyTick,
} from "../app/modules/notify";
import {
  STAFF_FANOUT_JOB,
  STAFF_NOTICE_JOB,
  StaffNotice,
  deliverStaffNotice,
  setStaffJobQueue,
} from "../helpers/notificationsHelper";
import {
  COPAY_HOLD_JOB,
  GPS_MILEAGE_JOB,
  recordGpsMileage,
  startCopayHoldSweep,
  sweepCopayHolds,
} from "../app/modules/booking/jobs";
import { logger } from "../shared/logger";

/** Staff bell rows + live events (HLD 2026-12-22 §3G): a failed write is retried. */
const runStaffFanOut = async (data: StaffFanOutJob, last: boolean) => {
  try {
    return await processStaffFanOut(data);
  } catch (error) {
    if (last) await markDelivery(data.deliveryId, "failed", { reason: (error as Error)?.name || "Error" });
    throw error;
  }
};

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
      case GPS_MILEAGE_JOB:
        return recordGpsMileage(job.data);
      case COPAY_HOLD_JOB:
        return sweepCopayHolds();
      case STAFF_FANOUT_JOB:
        return runStaffFanOut(job.data as StaffFanOutJob, (job.attemptsMade ?? 0) + 1 >= (job.opts.attempts ?? 1));
      case STAFF_NOTICE_JOB:
        return deliverStaffNotice((job.data as { notice: StaffNotice }).notice);
      default:
        return null;
    }
  },
  { ...bullMQOptions, concurrency: 5 },
);

scheduleWorker.on("ready", () => {
  console.log("✅ Notify schedule worker is ready");
  // Staff notices go through this queue from now on (inline until it is up).
  setStaffJobQueue((name, data) =>
    notifyScheduleQueue.add(name, data, { attempts: 5, backoff: { type: "exponential", delay: 2_000 } }),
  );
  void startNotifyTick();
  void startCopayHoldSweep();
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
