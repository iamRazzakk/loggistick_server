/**
 * Phase 3: audit of set-password invitations (QA-19 links). One row per link
 * sent: who sent it, to which account, which role / data access, and what
 * happened to it (queued → sent / failed → accepted, revoked, superseded by a
 * newer link, or expired). Never the link, the token or a password.
 */
import { JwtPayload } from "jsonwebtoken";
import { Schema, Types, model } from "mongoose";

export const INVITE_STATUSES = ["queued", "sent", "failed", "accepted", "revoked", "superseded"] as const;
export type InviteStatus = (typeof INVITE_STATUSES)[number];
/** Shown to staff: a sent link past its end time reads "expired". */
export type InviteDisplayStatus = InviteStatus | "expired";
/** Links that can still be used. */
export const OPEN_INVITE_STATUSES: InviteStatus[] = ["queued", "sent"];

export interface IInviteLog {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  email: string;
  kind: "dashboard" | "rider" | "driver";
  roleLabel?: string;
  dataScopeLabel?: string;
  sentBy?: Types.ObjectId | null;
  sentByEmail?: string;
  sentByRole?: string;
  status: InviteStatus;
  /** Short reason for "failed" (error type only, no addresses or content). */
  statusReason?: string;
  emailJobId?: string;
  expiresAt: Date;
  sentAt?: Date;
  failedAt?: Date;
  acceptedAt?: Date;
  revokedAt?: Date;
  revokedBy?: Types.ObjectId | null;
  createdAt?: Date;
  updatedAt?: Date;
}

const inviteLogSchema = new Schema<IInviteLog>(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    email: { type: String, required: true },
    kind: { type: String, enum: ["dashboard", "rider", "driver"], required: true },
    roleLabel: { type: String },
    dataScopeLabel: { type: String },
    sentBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    sentByEmail: { type: String },
    sentByRole: { type: String },
    status: { type: String, enum: INVITE_STATUSES, default: "queued", index: true },
    statusReason: { type: String, maxlength: 200 },
    emailJobId: { type: String },
    expiresAt: { type: Date, required: true },
    sentAt: { type: Date },
    failedAt: { type: Date },
    acceptedAt: { type: Date },
    revokedAt: { type: Date },
    revokedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true, versionKey: false },
);
inviteLogSchema.index({ createdAt: -1 });
inviteLogSchema.index({ user: 1, createdAt: -1 });

export const InviteLog = model<IInviteLog>("InviteLog", inviteLogSchema);

export const displayInviteStatus = (
  row: Pick<IInviteLog, "status" | "expiresAt">,
  now = new Date(),
): InviteDisplayStatus =>
  OPEN_INVITE_STATUSES.includes(row.status) && row.expiresAt && new Date(row.expiresAt) < now
    ? "expired"
    : row.status;

export type InviteMeta = {
  /** Staff who sent it; null for system / scripts. */
  sentBy?: JwtPayload | null;
  roleLabel?: string;
  dataScopeLabel?: string;
};

/** Ids come from job data and tokens untyped; Mongoose casts them. */
const oid = (id: unknown) => id as Types.ObjectId;

/** New link: older open links of the user are superseded (they stop working). */
export const recordInviteQueued = async (input: {
  userId: unknown;
  email: string;
  kind: IInviteLog["kind"];
  expiresAt: Date;
  meta?: InviteMeta;
}) => {
  await InviteLog.updateMany(
    { user: oid(input.userId), status: { $in: OPEN_INVITE_STATUSES } },
    { $set: { status: "superseded" } },
  );
  return InviteLog.create({
    user: oid(input.userId),
    email: input.email,
    kind: input.kind,
    roleLabel: input.meta?.roleLabel,
    dataScopeLabel: input.meta?.dataScopeLabel,
    sentBy: input.meta?.sentBy?.id ?? null,
    sentByEmail: input.meta?.sentBy?.email,
    sentByRole: input.meta?.sentBy?.role,
    status: "queued",
    expiresAt: input.expiresAt,
  });
};

/** Email worker: the mail server took it. */
export const markInviteSent = (inviteLogId: unknown) =>
  InviteLog.updateOne(
    { _id: oid(inviteLogId), status: "queued" },
    { $set: { status: "sent", sentAt: new Date() } },
  );

/** Email worker: every retry failed. Only the error type is kept. */
export const markInviteFailed = (inviteLogId: unknown, error: unknown) =>
  InviteLog.updateOne(
    { _id: oid(inviteLogId), status: { $in: OPEN_INVITE_STATUSES } },
    {
      $set: {
        status: "failed",
        failedAt: new Date(),
        statusReason: inviteFailureReason(error),
      },
    },
  );

/** Error class / SMTP code, without the message (it can carry addresses). */
export const inviteFailureReason = (error: unknown): string => {
  const e = error as { name?: string; code?: string | number; responseCode?: number } | undefined;
  const parts = [e?.name || "Error", e?.code, e?.responseCode].filter((p) => p !== undefined && p !== "");
  return parts.join(" ").slice(0, 200);
};

/** The person set their password from a link. */
export const markInvitesAccepted = (userId: unknown) =>
  InviteLog.updateMany(
    { user: oid(userId), status: { $in: OPEN_INVITE_STATUSES } },
    { $set: { status: "accepted", acceptedAt: new Date() } },
  );

/** Staff took the link back. Returns how many open links were revoked. */
export const markInvitesRevoked = async (userId: unknown, actor: JwtPayload) => {
  const result = await InviteLog.updateMany(
    { user: oid(userId), status: { $in: OPEN_INVITE_STATUSES } },
    { $set: { status: "revoked", revokedAt: new Date(), revokedBy: actor.id } },
  );
  return result.modifiedCount;
};
