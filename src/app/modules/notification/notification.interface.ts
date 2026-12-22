import { Model, Types } from "mongoose";

/**
 * What happened. Staff events go to the dispatch dashboard, the others to the
 * rider / driver app of the one person concerned.
 */
export const NOTIFICATION_EVENTS = [
  // dispatch dashboard
  "booking.created",
  "booking.cancelled",
  "booking.will_call",
  "driver_application.submitted",
  "driver_document.uploaded",
  "driver_document.expiring",
  "driver.status",
  "payment.received",
  "payment.failed",
  "operational.alert",
  // driver app
  "trip.assigned",
  "trip.reassigned",
  "trip.modified",
  "trip.cancelled",
  // customer app
  "booking.confirmed",
  "trip.status",
  // driver applicant
  "driver_application.approved",
  "driver_application.rejected",
  "driver_application.info_requested",
  "driver_document.reviewed",
  // admin broadcast
  "broadcast",
] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/** The record a notification opens. */
export const NOTIFICATION_ENTITY_TYPES = [
  "booking",
  "booking_series",
  "driver_application",
  "driver",
  "broadcast",
  // QA-14
  "rider",
  "user",
  "report",
  "vehicle",
  "funding_source",
  "system",
] as const;
export type NotificationEntityType = (typeof NOTIFICATION_ENTITY_TYPES)[number];

export type INotification = {
  text: string;
  description?: string;
  receiver?: Types.ObjectId;
  sender?: Types.ObjectId;
  read: boolean;
  referenceId?: string;
  screen?: "booking" | "chat" | "push_notification" | "driver_application";
  type?: "user" | "admin";
  /** Role of the receiver when it was sent (ADMIN / DISPATCHER / DRIVER / USER). */
  recipientRole?: string;
  /** A NotificationEvent, or a QA-14 catalog key (notify module). */
  event?: NotificationEvent | (string & {});
  entityType?: NotificationEntityType;
  entityId?: string;
  /** Where a click goes (dashboard path or app route). */
  link?: string;
  /** Same key + same receiver is stored once (retries, double clicks). */
  dedupeKey?: string;
  /** QA-14: passive (bell only), normal, urgent (stays until acknowledged). */
  urgency?: "passive" | "normal" | "urgent";
  ackRequired?: boolean;
  acknowledgedAt?: Date;
  acknowledgedBy?: Types.ObjectId;
  /** QA 2026-12-19: closed by the system (e.g. trip cancelled), not acknowledged by a person. */
  resolvedAt?: Date;
  resolvedReason?: string;
  createdAt?: Date;
};

export type NotificationModel = Model<INotification>;
