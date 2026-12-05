import { Schema, model } from "mongoose";
import { TRACKING_RETENTION_DAYS } from "./drivertracking.constants";
import {
  DriverLocationModel,
  IDriverLocationBucket,
} from "./drivertracking.interface";

const pointSchema = new Schema(
  {
    t: { type: Date, required: true },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    spd: { type: Number, default: 0 },
  },
  { _id: false },
);

const driverLocationSchema = new Schema<
  IDriverLocationBucket,
  DriverLocationModel
>(
  {
    driverId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    hour: { type: Date, required: true },
    points: { type: [pointSchema], default: [] },
    count: { type: Number, default: 0 },
  },
  { versionKey: false },
);

driverLocationSchema.index({ driverId: 1, hour: 1 }, { unique: true });
driverLocationSchema.index(
  { hour: 1 },
  { expireAfterSeconds: TRACKING_RETENTION_DAYS * 24 * 60 * 60 },
);

export const DriverLocation = model<IDriverLocationBucket, DriverLocationModel>(
  "DriverLocation",
  driverLocationSchema,
);
