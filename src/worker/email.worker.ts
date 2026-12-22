import { Worker } from "bullmq";
import { sendEmail } from "../services/email.service";
import { bullMQOptions } from "../config/bullMQ.config";
import { markInviteFailed, markInviteSent } from "../app/modules/user";
import { markDelivery } from "../app/modules/notify";

/** Invite delivery status (Phase 3); never fails the mail job itself. */
const updateInvite = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (error) {
    console.error("❌ Invite status not saved:", (error as Error)?.name);
  }
};

const worker = new Worker(
  "send-email",
  async (job) => {
    try {
      const { to, subject, html } = job.data;
      console.log(
        `📧 Processing email job ${job.id?.slice(0, 4)} to ${to.slice(0, 4)}`,
      );
      await sendEmail(to, subject, html);
      console.log(`✅ Email sent successfully to ${to.slice(0, 4)}`);
      if (job.data.inviteLogId) await updateInvite(() => markInviteSent(job.data.inviteLogId));
      if (job.data.deliveryId) await markDelivery(job.data.deliveryId, "sent");
    } catch (error) {
      console.error(`❌ Failed to send email for job ${job.id}:`, error);
      throw error;
    }
  },
  {
    ...bullMQOptions,
    concurrency: 5,
  },
);

worker.on("ready", () => {
  console.log("✅ Email worker is ready to process jobs");
});

worker.on("error", (err) => {
  console.error("❌ Email worker error:", err);
});

worker.on("completed", (job) => {
  console.log(
    `🎉 Job ${job.id?.slice(0, 4)} has been completed ${new Date().toLocaleString()}`,
  );
});

worker.on("failed", (job, err) => {
  // Last retry used up: the invitation was not delivered.
  const attempts = job?.opts?.attempts ?? 1;
  if (job?.data?.inviteLogId && (job.attemptsMade ?? 0) >= attempts) {
    void updateInvite(() => markInviteFailed(job.data.inviteLogId, err));
  }
  if (job?.data?.deliveryId && (job.attemptsMade ?? 0) >= attempts) {
    void markDelivery(job.data.deliveryId, "failed", { reason: (err as { code?: string })?.code ?? err?.name ?? "Error" });
  }
  console.error(
    `❌ Job ${job?.id?.slice(0, 4)} has failed with error: ${err.message}`,
  );
});

