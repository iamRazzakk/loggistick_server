import { model, Schema } from "mongoose";
import { INotification, NotificationModel } from "./notification.interface";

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
      enum: ["booking", "chat", "push_notification"],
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
  },
  {
    timestamps: true,
  },
);

// List (newest first), unread count / read-all, and broadcast de-duplication.
notificationSchema.index({ receiver: 1, createdAt: -1 });
notificationSchema.index({ receiver: 1, read: 1 });
notificationSchema.index({ referenceId: 1, receiver: 1 }, { sparse: true });

export const Notification =model<INotification, NotificationModel>(
  "Notification",
  notificationSchema,
);
