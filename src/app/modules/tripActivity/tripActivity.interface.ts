import { Types } from "mongoose";

/** The steps of a trip that show up in "Recent Activity". */
export const TRIP_ACTIVITY_TYPES = [
  "on_the_way_to_pickup",
  "driver_arrived",
  "passenger_onboard",
  "passenger_dropped_off",
] as const;

export type TripActivityType = (typeof TRIP_ACTIVITY_TYPES)[number];

/**
 * One step of one trip, saved when it happens. Kept apart from the booking so
 * the history stays even after the booking moves on to its next status.
 * Names are copied at the time of the event so the list needs no lookups.
 */
export type ITripActivity = {
  bookingId: Types.ObjectId;
  tripNo: string;
  type: TripActivityType;
  /** Booking status that produced this step (e.g. "trip-started"). */
  bookingStatus: string;
  riderId?: Types.ObjectId;
  riderName?: string;
  driverId?: Types.ObjectId;
  driverName?: string;
  serviceDate?: string;
  pickupTime?: string;
  /** Who changed the status (usually the driver, sometimes staff). */
  actorId?: Types.ObjectId;
  actorRole?: string;
  occurredAt: Date;
  createdAt: Date;
  updatedAt: Date;
};
