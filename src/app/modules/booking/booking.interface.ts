import { Model, Types } from "mongoose";
import { BookingStatus } from "../../../enums/BookingStatus";
import type { BookingAuditEntry, BookingChannel } from "./booking.channel";
import {
  ChargeOutcome,
  PricedLeg,
  SelectedRouteMiles,
} from "./pricing/tripPricing";

/** QA 2026-12-22: the assigned driver's vehicle, copied at assign time. */
export type BookingVehicle = {
  make: string | null;
  model: string | null;
  color: string | null;
  plate: string | null;
};

/** "suggested" = the server's / form's suggestion; "manual" = typed by staff. */
export type PickupTimeSource = "suggested" | "manual";

export type IBooking = {
  userId: Types.ObjectId;
  pickupLocation: number[];
  dropOffLocation: number[];
  stopAddress?: number[];
  /** Address text as the user picked it (for display + recent addresses). */
  pickupAddress?: string;
  dropOffAddress?: string;
  stopAddressText?: string;
  mobilityRequirements: Types.ObjectId;
  tripNote?: string;
  internalPrivateNote?: string;
  tripType: "one-way" | "round-trip";
  tripReason: string;
  passengerSeats: number;
  /** Payer org for this trip (County.payersId / booking create). */
  payerSource?: Types.ObjectId;
  programContext?: string;
  serviceDate: string;
  appointmentTime: string;
  pickupTime: string;
  returnTime?: string;
  returnDate?: string;
  reservationId?: string;
  legRole?: "outbound" | "return";
  linkedLegId?: Types.ObjectId;
  willCall?: boolean;
  willCallStatus?: "awaiting" | "requested" | "activated";
  willCallRequestedAt?: Date;
  willCallActivatedAt?: Date;
  recurringBooking: boolean;
  selectedDate?:
    | "saturday"
    | "sunday"
    | "monday"
    | "tuesday"
    | "wednesday"
    | "thursday"
    | "friday"
    | string[];
  endDate?: string;
  driverId?: Types.ObjectId;
  /**
   * QA 2026-12-22: the assigned driver's vehicle at assign time (cleared on
   * unassign, replaced on reassign). `vehicle` is a copy for the apps.
   */
  vehicleId?: Types.ObjectId | null;
  vehicle?: BookingVehicle | null;
  /** +1 on every assign / unassign / reassign (notification dedupe key). */
  assignSeq?: number;
  /** Whether the pickup time is the suggestion or typed by staff (kept on route changes). */
  pickupTimeSource?: PickupTimeSource;
  /** Super-admin-only, always "completed" (select: false in the schema). */
  adminStatus?: "completed";
  bookingStatus: BookingStatus;
  recurringBatchId?: string;

  /**
   * Rider-facing copay only (what the passenger pays).
   * Customer app shows this amount — not `totalPrice` / org share.
   */
  passengerCoPay?: number;

  /**
   * Full trip price for the booking (billable total).
   * Prefer this name over legacy aliases when reading/writing fare totals.
   */
  totalPrice?: number;

  /**
   * Funding-source / county share of the trip (full FS charge; copay is not subtracted).
   * Hidden from the passenger role. With `passengerCoPay`, makes up `totalPrice`.
   */
  organizationContribution?: number;
  /** QA 2026-12-19: quoted fare kept when a cancel / no-show changes the billable fare. */
  originalQuote?: {
    totalPrice?: number;
    passengerCoPay?: number;
    organizationContribution?: number;
    recordedAt?: Date;
  };
  calculatedRouteMileage?: number | null;
  actualGpsMileage?: number | null;
  /** Why the trip has no GPS miles. Server-set. */
  gpsMileageNote?: string;
  /** Co-pay held on the saved card before the trip. Server-set (booking.copayHold). */
  copayHold?: CopayHold;
  straightLineMileage?: number;
  billingMileage?: number;
  billingMileageSource?: string;
  pricingLegs?: PricedLeg[];
  /**
   * Staff only: driving miles of the route picked on the booking map, per leg.
   * Kept so a later re-price bills the same route; cleared when the trip's
   * points change without a new pick.
   */
  selectedRouteMiles?: SelectedRouteMiles | null;
  cancellationOutcome?: ChargeOutcome;
  noShowOutcome?: ChargeOutcome;
  isApproved?: "pending" | "approved" | "rejected";
  paymentStatus?: "pending" | "paid" | "failed";

  /** Open Stripe Checkout session, so a retry does not create a second charge. */
  stripeCheckoutSessionId?: string;
  countyId?: Types.ObjectId;
  cancelledBy?: Types.ObjectId;
  /** Server-set audit of program-rule overrides. */
  ruleOverrides?: {
    at: Date;
    by?: Types.ObjectId;
    role?: string;
    action: "create" | "edit";
    reason?: string;
    violations: string[];
  }[];
  bookingChannel?: BookingChannel;
  driverLastLocation?: { lat: number; lng: number; at: Date };
  auditTrail?: BookingAuditEntry[];
  driverArrivedAt?: string;
  driverPicupAt?: string;
  driverDropOffAt?: string;
  noShowReason?: string;
  noShowAt?: string;
  noShowBy?: Types.ObjectId;
  /** Why the trip was cancelled (or a pending trip declined). */
  cancellationReason?: string;
};

export type CopayHold = {
  /** placing -> held -> captured | released; or no_card / failed. */
  status: "placing" | "held" | "captured" | "released" | "no_card" | "failed";
  amount?: number;
  intentId?: string;
  /** Counts up: a new hold never reuses an old Stripe request. */
  attempt: number;
  at: Date;
  reason?: string;
};

export type BookingModel = Model<IBooking>;
