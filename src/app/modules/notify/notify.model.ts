import { Schema, Types, model } from "mongoose";
import { AUDIENCES, CHANNELS, Audience, Channel, Template, Urgency } from "./notify.catalog";

// ---------- Settings (one document) ----------

export type EventOverride = {
  enabled?: boolean;
  urgency?: Urgency;
  channels?: Partial<Record<Audience, Channel[]>>;
  templates?: Partial<Record<"rider" | "driver" | "user" | "staff", Partial<Template>>>;
};

export type NotifyTiming = {
  /** N-28: reminder this many hours before pickup (0 = off). */
  reminderDayBeforeHours: number;
  /** N-29: reminder this many minutes before pickup (0 = off). */
  reminderHourBeforeMinutes: number;
  /** N-26: alert when a trip has no driver this many minutes before pickup. */
  unassignedMinutesBeforePickup: number;
  /** N-49: driver not arrived this many minutes after pickup time. */
  driverLateMinutes: number;
  /** N-50: not picked up this many minutes after pickup time. */
  missedWindowMinutes: number;
  /** N-61: default Will Call response limit (a Funding Source may override). */
  willCallResponseMinutes: number;
  /** Urgent staff notices: escalate if not acknowledged within this time. */
  ackEscalationMinutes: number;
  /** N-19: a trip booked for less than this many hours ahead is "same day". */
  sameDayHours: number;
  /** N-106 / N-107: hour of day (business time zone) for the summary / check. */
  dailySummaryHour: number;
  unresolvedCheckHour: number;
  /** N-101: tell riders this many days before eligibility ends. */
  eligibilityExpiryDays: number;
  /** N-69: remind about an unpaid co-pay after this many days (repeats weekly). */
  outstandingPaymentDays: number;
  /** N-87 / N-88: days ahead for vehicle insurance and service. */
  vehicleExpiryDays: number;
  /** N-93: ratings at or below this many stars alert staff. */
  lowRatingThreshold: number;
};

export const DEFAULT_TIMING: NotifyTiming = {
  reminderDayBeforeHours: 24,
  reminderHourBeforeMinutes: 60,
  unassignedMinutesBeforePickup: 120,
  driverLateMinutes: 10,
  missedWindowMinutes: 30,
  willCallResponseMinutes: 60,
  ackEscalationMinutes: 15,
  sameDayHours: 24,
  dailySummaryHour: 18,
  unresolvedCheckHour: 21,
  eligibilityExpiryDays: 14,
  outstandingPaymentDays: 3,
  vehicleExpiryDays: 30,
  lowRatingThreshold: 2,
};

/** Who gets staff email / SMS (never every employee). */
export type NotifyRouting = {
  dispatchEmails: string[];
  adminEmails: string[];
  financeEmails: string[];
  systemEmails: string[];
  dispatchPhones: string[];
  adminPhones: string[];
};

export type INotifySettings = {
  key: string;
  events: Record<string, EventOverride>;
  timing: NotifyTiming;
  /** N-61: per Funding Source Will Call response limit in minutes. */
  willCallLimits: { countyId: Types.ObjectId; minutes: number }[];
  routing: NotifyRouting;
  /** Email and SMS go only to these test addresses while on. */
  testMode: { enabled: boolean; emails: string[]; phones: string[] };
  updatedBy?: Types.ObjectId;
};

const timingFields = Object.fromEntries(
  Object.entries(DEFAULT_TIMING).map(([k, v]) => [k, { type: Number, default: v, min: 0 }]),
);

const notifySettingsSchema = new Schema<INotifySettings>(
  {
    key: { type: String, default: "default", unique: true },
    events: { type: Schema.Types.Mixed, default: {} },
    timing: { type: new Schema(timingFields, { _id: false }), default: () => ({}) },
    willCallLimits: {
      type: [
        new Schema(
          { countyId: { type: Schema.Types.ObjectId, ref: "County" }, minutes: { type: Number, min: 1 } },
          { _id: false },
        ),
      ],
      default: [],
    },
    routing: {
      dispatchEmails: { type: [String], default: [] },
      adminEmails: { type: [String], default: [] },
      financeEmails: { type: [String], default: [] },
      systemEmails: { type: [String], default: [] },
      dispatchPhones: { type: [String], default: [] },
      adminPhones: { type: [String], default: [] },
    },
    testMode: {
      enabled: { type: Boolean, default: false },
      emails: { type: [String], default: [] },
      phones: { type: [String], default: [] },
    },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true, minimize: false },
);

export const NotifySettings = model<INotifySettings>("NotifySettings", notifySettingsSchema);

// ---------- Delivery log (one row per recipient and channel) ----------

export const DELIVERY_STATUSES = ["queued", "sent", "failed", "skipped"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export type INotificationDelivery = {
  _id: Types.ObjectId;
  event: string;
  ids: string[];
  entityType?: string;
  entityId?: string;
  audience: Audience;
  channel: Channel;
  recipient?: Types.ObjectId | null;
  /** Masked email / phone (never the full address). */
  to?: string;
  status: DeliveryStatus;
  /** Why it was skipped or failed (error type / code only). */
  reason?: string;
  attempts: number;
  /** Rendered text, kept so an admin can resend it. */
  title: string;
  body: string;
  urgency: Urgency;
  dedupeKey: string;
  providerId?: string;
  sentAt?: Date;
  failedAt?: Date;
  resentBy?: Types.ObjectId;
  createdAt?: Date;
};

const deliverySchema = new Schema<INotificationDelivery>(
  {
    event: { type: String, required: true, index: true },
    ids: { type: [String], default: [] },
    entityType: { type: String },
    entityId: { type: String, index: true },
    audience: { type: String, enum: AUDIENCES, required: true },
    channel: { type: String, enum: CHANNELS, required: true },
    recipient: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    to: { type: String },
    status: { type: String, enum: DELIVERY_STATUSES, default: "queued", index: true },
    reason: { type: String },
    attempts: { type: Number, default: 0 },
    title: { type: String, required: true },
    body: { type: String, required: true },
    urgency: { type: String, default: "normal" },
    dedupeKey: { type: String, required: true, unique: true },
    providerId: { type: String },
    sentAt: { type: Date },
    failedAt: { type: Date },
    resentBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);
deliverySchema.index({ status: 1, createdAt: -1 });
// Kept 180 days.
deliverySchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600, name: "delivery_ttl" });

export const NotificationDelivery = model<INotificationDelivery>("NotificationDelivery", deliverySchema);
