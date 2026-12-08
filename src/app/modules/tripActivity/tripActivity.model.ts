import { model, Schema } from "mongoose";
import { ITripActivity, TRIP_ACTIVITY_TYPES } from "./tripActivity.interface";

const tripActivitySchema = new Schema<ITripActivity>(
  {
    bookingId: { type: Schema.Types.ObjectId, ref: "Booking", required: true },
    tripNo: { type: String, required: true },
    type: { type: String, enum: TRIP_ACTIVITY_TYPES, required: true },
    bookingStatus: { type: String, required: true },
    riderId: { type: Schema.Types.ObjectId, ref: "User" },
    riderName: { type: String },
    driverId: { type: Schema.Types.ObjectId, ref: "User" },
    driverName: { type: String },
    serviceDate: { type: String },
    pickupTime: { type: String },
    actorId: { type: Schema.Types.ObjectId, ref: "User" },
    actorRole: { type: String },
    occurredAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false },
);

tripActivitySchema.index({ occurredAt: -1 });
tripActivitySchema.index({ type: 1, occurredAt: -1 });
tripActivitySchema.index({ bookingId: 1, occurredAt: -1 });
tripActivitySchema.index({ driverId: 1, occurredAt: -1 });

export const TripActivity = model<ITripActivity>(
  "TripActivity",
  tripActivitySchema,
);
