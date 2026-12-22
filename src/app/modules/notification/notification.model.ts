import { model, Schema } from "mongoose";
import {
  INotification,
  NOTIFICATION_ENTITY_TYPES,
  NotificationModel,
} from "./notification.interface";

const notificationSchema = new Schema<INotification, NotificationModel>(
  {
    text: {
      type: String,
      required: true,
    },
    sender: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    receiver: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    referenceId: {
      type: String,
      required: false,
    },
    screen: {
      type: String,
      enum: ["booking", "chat", "push_notification", "driver_application"],
      required: false,
    },
    read: {
      type: Boolean,
      default: false,
    },
    description: {
      type: String,
      required: false,
    },
    type: {
      type: String,
      enum: ["admin", "user"],
      required: false,
    },
    recipientRole: { type: String, required: false },
    // Older events, or a QA-14 catalog key (notify module).
    event: { type: String, required: false },
    entityType: { type: String, enum: NOTIFICATION_ENTITY_TYPES, required: false },
    entityId: { type: String, required: false },
    link: { type: String, required: false },
    dedupeKey: { type: String, required: false },
    urgency: { type: String, enum: ["passive", "normal", "urgent"], required: false },
    ackRequired: { type: Boolean, required: false },
    acknowledgedAt: { type: Date, required: false },
    acknowledgedBy: { type: Schema.Types.ObjectId, ref: "User", required: false },
    resolvedAt: { type: Date, required: false },
    resolvedReason: { type: String, required: false },
  },
  {
    timestamps: true,
  },
);

// List (newest first), unread count / read-all, and broadcast de-duplication.
notificationSchema.index({ receiver: 1, createdAt: -1 });
notificationSchema.index({ receiver: 1, read: 1 });
notificationSchema.index({ referenceId: 1, receiver: 1 }, { sparse: true });
// No duplicates: one row per receiver + dedupeKey (only rows that have a key).
notificationSchema.index(
  { receiver: 1, dedupeKey: 1 },
  { unique: true, partialFilterExpression: { dedupeKey: { $type: "string" } } },
);

export const Notification =model<INotification, NotificationModel>(
  "Notification",
  notificationSchema,
);
