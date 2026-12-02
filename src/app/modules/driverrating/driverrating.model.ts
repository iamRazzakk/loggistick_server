import { Schema, model } from "mongoose";
import { IDriverrating, DriverratingModel } from "./driverrating.interface";

const driverratingSchema = new Schema<IDriverrating, DriverratingModel>(
  {
    driverId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    tripId: {
      type: Schema.Types.ObjectId,
      ref: "Booking",
      required: true,
    },
    rating: {
      type: Number,
      required: true,
      min: 1,
      max: 5,
    },
    comment: {
      type: String,
      default: "",
      maxlength: 1000,
    },
  },
  {
    timestamps: true,
  },
);

// One rating per trip; also blocks two parallel "rate" requests.
driverratingSchema.index({ tripId: 1 }, { unique: true });
// A driver's ratings: list page + average (vehicle-assign list).
driverratingSchema.index({ driverId: 1, createdAt: -1 });

export const Driverrating = model<IDriverrating, DriverratingModel>(
  "Driverrating",
  driverratingSchema,
);
