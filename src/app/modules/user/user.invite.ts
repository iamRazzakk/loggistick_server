/**
 * Accounts created by staff (QA-19): nobody picks or sees the password. The
 * account gets a random one, and the person gets a single-use link to set
 * their own. Only the token's SHA-256 is stored; the link carries the raw
 * token in the URL fragment, so it never reaches server or proxy logs.
 * Sending a new link makes the older one stop working.
 */
import { randomBytes, randomUUID } from "crypto";
import config from "../../../config";
import { emailQueue } from "../../../queue/email.queue";
import { emailTemplate } from "../../../shared/emailTemplate";
import { issueResetToken } from "../resetToken";
import { InviteMeta, recordInviteQueued } from "./user.inviteLog";

/** How long a set-password link works. */
export const INVITE_TTL_HOURS = 48;

/** Password for a staff-created account until the person sets their own. */
export const unusablePassword = () => randomBytes(32).toString("base64url");

export type SetupLinkKind = "dashboard" | "rider" | "driver";

export interface SetupLinkTarget {
  _id: unknown;
  email?: string;
  firstName?: string;
  lastName?: string;
  middleName?: string;
}

/** Dashboard page that sets the password; `app=1` tells it to point to the app. */
export const setupLinkUrl = (token: string, kind: SetupLinkKind) =>
  `${config.dashboard.url}/reset-password#invite=${token}${kind === "dashboard" ? "" : "&app=1"}`;

const fullName = (u: SetupLinkTarget) =>
  [u.firstName, u.middleName, u.lastName].filter(Boolean).join(" ").trim() || "there";

/**
 * Emails the link. Throws if the token or the mail job can't be created.
 * Phase 3: each link is recorded in InviteLog (who, to whom, role, data
 * access, delivery status); the email worker marks it sent or failed.
 */
export const sendAccountSetupLink = async (
  user: SetupLinkTarget,
  kind: SetupLinkKind,
  meta?: InviteMeta,
) => {
  const ttlMs = INVITE_TTL_HOURS * 60 * 60 * 1000;
  const token = await issueResetToken(user._id, ttlMs);
  const invite = await recordInviteQueued({
    userId: user._id,
    email: user.email!,
    kind,
    expiresAt: new Date(Date.now() + ttlMs),
    meta: {
      ...meta,
      roleLabel: meta?.roleLabel ?? (kind === "dashboard" ? user.middleName || "Dispatcher" : kind),
    },
  });
  const setupUrl = setupLinkUrl(token, kind);
  const mail =
    kind === "dashboard"
      ? emailTemplate.dispatcherInvited({
          email: user.email!,
          firstName: user.firstName ?? "",
          lastName: user.lastName ?? "",
          // Dispatchers keep their role title in middleName.
          roleLabel: user.middleName || "Dispatcher",
          inviteUrl: setupUrl,
          loginUrl: `${config.dashboard.url}/login`,
          expiresInHours: INVITE_TTL_HOURS,
          supportEmail: config.email.replyTo,
        })
      : emailTemplate.appAccountSetup({
          email: user.email!,
          name: fullName(user),
          accountLabel: kind,
          setupUrl,
          expiresInHours: INVITE_TTL_HOURS,
          supportEmail: config.email.replyTo,
        });
  const jobId = randomUUID();
  try {
    await emailQueue.add("send-email", {
      jobId,
      to: mail.to,
      subject: mail.subject,
      html: mail.html,
      type: "create_account",
      inviteLogId: String(invite._id),
    });
  } catch (error) {
    await invite.updateOne({ $set: { status: "failed", failedAt: new Date(), statusReason: "QueueError" } });
    throw error;
  }
  await invite.updateOne({ $set: { emailJobId: jobId } });
};

/** QA-18: tells an existing rider/driver they now also have dashboard access. */
export const sendDashboardAccessNotice = async (user: SetupLinkTarget, roleLabel: string) => {
  const mail = emailTemplate.dashboardAccessGranted({
    email: user.email!,
    firstName: user.firstName ?? "",
    lastName: user.lastName ?? "",
    roleLabel,
    loginUrl: `${config.dashboard.url}/login`,
    supportEmail: config.email.replyTo,
  });
  await emailQueue.add("send-email", {
    jobId: randomUUID(),
    to: mail.to,
    subject: mail.subject,
    html: mail.html,
    type: "create_account",
  });
};
