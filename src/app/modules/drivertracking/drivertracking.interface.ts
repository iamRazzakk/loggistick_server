import { Model, Types } from "mongoose";

/** One stored GPS point. Short field names keep buckets small. */
export type ITrackedPoint = {
  /** fix time, epoch ms (Date in MongoDB) */
  t: number;
  lat: number;
  lng: number;
  /** speed in mph, one decimal */
  spd: number;
};

export type IStoredTrackedPoint = Omit<ITrackedPoint, "t"> & { t: Date };

/** One document per driver per hour (bucket pattern). */
export type IDriverLocationBucket = {
  driverId: Types.ObjectId;
  hour: Date;
  points: IStoredTrackedPoint[];
  count: number;
};

export type DriverLocationModel = Model<IDriverLocationBucket>;

/** What the driver app sends for one fix. */
export type IIncomingLocation = {
  lat?: unknown;
  lng?: unknown;
  /** m/s as reported by the device GPS; null/negative = unknown */
  speed?: unknown;
  heading?: unknown;
  accuracy?: unknown;
  timestamp?: unknown;
};

export type IPresentedTrackPoint = {
  t: string;
  lat: number;
  lng: number;
  speedMph: number;
};

export type ITrackSummary = {
  pointCount: number;
  distanceMiles: number;
  maxSpeedMph: number;
  avgMovingSpeedMph: number;
  firstAt: string | null;
  lastAt: string | null;
};
