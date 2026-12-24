import { Schema, model } from "mongoose";
import { BookingModel, IBooking } from "./booking.interface";
import { BOOKING_CHANNELS } from "./booking.channel";

const bookingSchema = new Schema<IBooking, BookingModel>(
  {
    // user data
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    // pickup and drop off and county coverage
    pickupLocation: {
      type: [Number],
      required: true,
    },
    dropOffLocation: {
      type: [Number],
      required: true,
    },
    stopAddress: {
      type: [Number],
      required: false,
    },
    // Address text the user picked (the points above are what is priced).
    pickupAddress: { type: String, trim: true, maxlength: 300 },
    dropOffAddress: { type: String, trim: true, maxlength: 300 },
    stopAddressText: { type: String, trim: true, maxlength: 300 },

    // mobility requirements
    mobilityRequirements: {
      type: Schema.Types.ObjectId,
      ref: "Mobility",
      required: true,
    },

    // note
    tripNote: {
      type: String,
      required: false,
    },
    internalPrivateNote: {
      type: String,
      required: false,
    },

    tripType: {
      type: String,
      enum: ["one-way", "round-trip"],
      required: true,
    },
    // Free text; funding sources define their own trip reasons.
    tripReason: {
      type: String,
      required: true,
      trim: true,
    },
    passengerSeats: {
      type: Number,
      required: true,
    },
    payerSource: {
      type: Schema.Types.ObjectId,
      ref: "Payers",
      required: false,
    },
    programContext: {
      type: String,
      required: false,
    },
    serviceDate: {
      type: String,
      required: true,
    },
    appointmentTime: {
      type: String,
      required: true,
    },
    pickupTime: {
      type: String,
      required: true,
    },
    returnTime: {
      type: String,
      required: false,
    },
    /** Round trip: the return pickup's date (overnight / next-day returns). */
    returnDate: { type: String, required: false },
    /**
     * Round trip = two bookings. Both carry the same reservationId; legRole
     * says which leg this is and linkedLegId points to the other one.
     */
    reservationId: { type: String, index: true },
    legRole: { type: String, enum: ["outbound", "return"] },
    linkedLegId: { type: Schema.Types.ObjectId, ref: "Booking" },
    /** Return leg with no time yet: dispatch activates it when the rider calls. */
    willCall: { type: Boolean },
    willCallStatus: { type: String, enum: ["awaiting", "requested", "activated"] },
    willCallRequestedAt: { type: Date },
    willCallActivatedAt: { type: Date },
    recurringBooking: {
      type: Boolean,
      required: true,
      default: false,
    },
    selectedDate: {
      type: [String],
      enum: [
        "saturday",
        "sunday",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
      ],
      required: false,
    },
    endDate: {
      type: String,
      required: false,
    },
    driverId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: false,
    },
    // QA 2026-12-22: vehicle of the assigned driver, set at assign time and
    // cleared on unassign. `vehicle` is the copy the apps show.
    vehicleId: {
      type: Schema.Types.ObjectId,
      ref: "Vehicle",
      required: false,
    },
    vehicle: {
      type: new Schema(
        {
          make: { type: String, default: null },
          model: { type: String, default: null },
          color: { type: String, default: null },
          plate: { type: String, default: null },
        },
        { _id: false },
      ),
      required: false,
      default: undefined,
    },
    // +1 on every assign / unassign / reassign (single and bulk).
    assignSeq: { type: Number, default: 0 },
    // Older bookings have no value: read as "suggested".
    pickupTimeSource: {
      type: String,
      enum: ["suggested", "manual"],
      default: "suggested",
    },
    // Super-admin-only status. Always "completed"; hidden from every query
    // unless selected with "+adminStatus". Independent of bookingStatus.
    adminStatus: {
      type: String,
      enum: ["completed"],
      default: "completed",
      immutable: true,
      select: false,
    },
    bookingStatus: {
      type: String,
      enum: [
        "pending",
        "assigned",
        "in-progress",
        "confirmed",
        "cancelled",
        // Was missing here although validation allowed it, so updates failed.
        "trip-started",
        "trip-completed",
        "completed",
        "no-show",
      ],
      required: true,
      default: "pending",
    },
    recurringBatchId: {
      type: String,
      required: false,
      index: true,
    },
    isApproved: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      required: false,
    },
    paymentStatus: {
      type: String,
      enum: ["pending", "paid", "failed"],
      required: false,
      default: "pending",
    },
    cancelledBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: false,
    },
    stripeCheckoutSessionId: {
      type: String,
      required: false,
    },
    countyId: {
      type: Schema.Types.ObjectId,
      ref: "County",
      required: false,
    },
    // Fare — keep in sync with IBooking (passengerCoPay / totalPrice / organizationContribution)
    /** Rider-facing copay only (what the passenger pays). */
    passengerCoPay: {
      type: Number,
      required: false,
      default: 0,
    },
    /** Full trip price for the booking (billable total). */
    totalPrice: {
      type: Number,
      required: false,
      default: 0,
    },
    /**
     * Funding-source / county share (full FS charge; copay is not subtracted).
     * With passengerCoPay, makes up totalPrice.
     */
    organizationContribution: {
      type: Number,
      required: false,
      default: 0,
    },
    /**
     * QA 2026-12-19: the fare as quoted, kept when a cancel / no-show replaces
     * the billable fare (often with $0), so history still shows the quote.
     */
    originalQuote: {
      type: new Schema(
        {
          totalPrice: Number,
          passengerCoPay: Number,
          organizationContribution: Number,
          recordedAt: Date,
        },
        { _id: false },
      ),
      required: false,
    },
    calculatedRouteMileage: { type: Number, required: false },
    actualGpsMileage: { type: Number, required: false },
    gpsMileageNote: { type: String, required: false },
    copayHold: {
      type: new Schema(
        {
          status: {
            type: String,
            enum: ["placing", "held", "captured", "released", "no_card", "failed"],
            required: true,
          },
          amount: Number,
          intentId: String,
          attempt: { type: Number, default: 0 },
          at: Date,
          reason: String,
        },
        { _id: false },
      ),
      required: false,
    },
    straightLineMileage: { type: Number, required: false },
    billingMileage: { type: Number, required: false },
    billingMileageSource: { type: String, required: false },
    pricingLegs: { type: Schema.Types.Mixed, required: false },
    selectedRouteMiles: {
      type: new Schema(
        {
          outbound: { type: Number, required: false },
          return: { type: Number, required: false },
        },
        { _id: false },
      ),
      required: false,
      default: undefined,
    },
    /**
     * Audit of every program-rule override on this trip (QA-04 / item 8):
     * who, role, when, why, and which rules it broke. Server-set only.
     */
    ruleOverrides: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            by: { type: Schema.Types.ObjectId, ref: "User" },
            role: { type: String },
            action: { type: String, enum: ["create", "edit"], required: true },
            reason: { type: String, maxlength: 1000 },
            violations: { type: [String], default: [] },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    /** Driver's last shared GPS on this trip (throttled; for arrival checks). */
    driverLastLocation: {
      type: new Schema(
        { lat: Number, lng: Number, at: Date },
        { _id: false },
      ),
      default: undefined,
    },
    /** Where the booking was first submitted. Set once by the server. */
    bookingChannel: {
      type: String,
      enum: [...BOOKING_CHANNELS],
      immutable: true,
    },
    /** Who did what, when, from which channel (server-set; see booking.audit). */
    auditTrail: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            by: { type: Schema.Types.ObjectId, ref: "User" },
            role: { type: String },
            name: { type: String },
            channel: { type: String, enum: [...BOOKING_CHANNELS] },
            action: { type: String, required: true },
            summary: { type: String, required: true },
            changes: { type: [Schema.Types.Mixed], default: undefined },
            reason: { type: String, maxlength: 1000 },
            // Optional staff note on a cancel / no-show (QA 2026-12-22).
            note: { type: String, maxlength: 500 },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    cancellationOutcome: {
      type: String,
      enum: ["none", "passenger_only", "funding_source_only", "both"],
      required: false,
    },
    noShowOutcome: {
      type: String,
      enum: ["none", "passenger_only", "funding_source_only", "both"],
      required: false,
    },
    driverArrivedAt: {
      type: String,
      required: false,
    },
    // No-show audit (PDF §41/§48): why, when, and who marked it.
    noShowReason: { type: String, required: false },
    noShowAt: { type: String, required: false },
    noShowBy: { type: Schema.Types.ObjectId, ref: "User", required: false },
    // Why staff (or the rider) cancelled / why a pending trip was declined.
    // Shown in trip history and the audit trail.
    cancellationReason: { type: String, required: false, maxlength: 500 },
    driverPicupAt: {
      type: String,
      required: false,
    },
    // When the trip was completed (rider dropped off). "yyyy-MM-dd HH:mm:ss".
    driverDropOffAt: {
      type: String,
      required: false,
    },
  },
  {
    timestamps: true,
  },
);
//
bookingSchema.index({ userId: 1 });
bookingSchema.index({ driverId: 1 });
bookingSchema.index({ vehicleId: 1 });
bookingSchema.index({ serviceDate: 1 });
bookingSchema.index({ bookingStatus: 1 });
bookingSchema.index({ driverId: 1, serviceDate: 1 });
bookingSchema.index({ userId: 1, serviceDate: 1 });
bookingSchema.index({ bookingStatus: 1, serviceDate: 1 });
bookingSchema.index({ userId: 1, bookingStatus: 1, serviceDate: 1 });
// Pending queue (GET /booking): isApproved = "pending", newest first.
bookingSchema.index({ isApproved: 1, createdAt: -1 });
// Dispatch board (GET /booking/approved): isApproved + bookingStatus $in, newest first
// (two index ranges merged in order, no in-memory sort).
bookingSchema.index({ isApproved: 1, bookingStatus: 1, createdAt: -1 });
// Driver's completed-trip count on GET /booking/:id (COUNT_SCAN).
bookingSchema.index({ driverId: 1, bookingStatus: 1 });
// Co-pay holds to release (only trips that ever had one are indexed).
bookingSchema.index({ "copayHold.status": 1 }, { sparse: true });
export const Booking = model<IBooking, BookingModel>("Booking", bookingSchema);
