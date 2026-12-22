import { Model, Types } from "mongoose";

export const BROADCAST_AUDIENCES = [
  "ALL",
  "USER",
  "DRIVER",
  "DISPATCHER",
] as const;

export type BroadcastAudience = (typeof BROADCAST_AUDIENCES)[number];

/** QA-14 N-111/112: how a broadcast is delivered (push = app + in-app list). */
export const BROADCAST_CHANNELS = ["push", "email", "sms"] as const;
export type BroadcastChannel = (typeof BROADCAST_CHANNELS)[number];
/** Most specific people one broadcast may name. */
export const BROADCAST_MAX_USER_IDS = 500;

export const BROADCAST_STATUSES = ["queued", "sent", "failed"] as const;

type BroadcastStatus = (typeof BROADCAST_STATUSES)[number];

export type IBroadcastNotification = {
  title: string;
  description: string;
  audience: BroadcastAudience[];
  /** Riders of these Funding Sources only (drivers / dispatchers unaffected). */
  countyIds?: Types.ObjectId[];
  /** These people only (audience roles still filter). */
  userIds?: Types.ObjectId[];
  channels?: BroadcastChannel[];
  sentBy: Types.ObjectId;
  successCount: number;
  failureCount: number;
  status: BroadcastStatus;
};

export type BroadcastNotificationModel = Model<IBroadcastNotification>;
