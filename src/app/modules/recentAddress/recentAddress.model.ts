import { Schema, model } from "mongoose";
import { IRecentAddress, RecentAddressModel } from "./recentAddress.interface";

const recentAddressSchema = new Schema<IRecentAddress, RecentAddressModel>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    address: { type: String, required: true, trim: true, maxlength: 300 },
    addressKey: { type: String, required: true, maxlength: 300 },
    location: { type: [Number], required: true },
    pointDisputed: { type: Boolean, default: false },
    lastUsedAt: { type: Date, required: true },
    useCount: { type: Number, default: 1, min: 1 },
  },
  { timestamps: true, versionKey: false },
);

// One row per passenger + address (upsert target); list = newest first.
recentAddressSchema.index({ userId: 1, addressKey: 1 }, { unique: true });
recentAddressSchema.index({ userId: 1, lastUsedAt: -1 });

export const RecentAddress = model<IRecentAddress, RecentAddressModel>(
  "RecentAddress",
  recentAddressSchema,
);
