/** Booking channels and audit entry shape (no model import: the model uses these). */
import type { Types } from "mongoose";

export const BOOKING_CHANNELS = [
  "customer_app",
  "dispatcher_portal",
  "admin_dashboard",
  "driver_app",
  "facility_portal",
  "website",
  "external_api",
  "system",
] as const;
export type BookingChannel = (typeof BOOKING_CHANNELS)[number];

export type AuditChange = { field: string; from?: unknown; to?: unknown };

export type BookingAuditEntry = {
  at: Date;
  by?: Types.ObjectId;
  role?: string;
  name?: string;
  channel: BookingChannel;
  action: string;
  summary: string;
  changes?: AuditChange[];
  reason?: string;
  /** Optional staff note (cancel / no-show). */
  note?: string;
};

