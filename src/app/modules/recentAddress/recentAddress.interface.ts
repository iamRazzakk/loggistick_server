import { Model, Types } from "mongoose";

/** One address a passenger travelled from / to, newest use first. */
export type IRecentAddress = {
  /** The passenger (the rider the trip is for, also when staff booked it). */
  userId: Types.ObjectId;
  /** As shown to the user (from the client's address search / map). */
  address: string;
  /** Same address, normalised: the dedupe key per passenger. */
  addressKey: string;
  /** [lng, lat], as booking points are stored. */
  location: number[];
  lastUsedAt: Date;
  useCount: number;
};

export type RecentAddressModel = Model<IRecentAddress>;
