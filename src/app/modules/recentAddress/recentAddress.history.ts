import { Types } from "mongoose";
import { errorLogger } from "../../../shared/logger";
import { Booking } from "../booking";
import type { AddressUse } from "./recentAddress.service";

/** How many of the passenger's latest trips are checked. */
export const PAST_TRIPS_CHECKED = 200;

/**
 * Address text + point of the passenger's latest trips (read only). The
 * recent-address list uses them to spot a saved point that a trip also used
 * for a different address. Never throws: without them the list is still sent.
 */
export const pastAddressUses = async (userId: string): Promise<AddressUse[]> => {
  try {
    if (!/^[0-9a-f]{24}$/i.test(userId)) return [];
    const trips = await Booking.find({ userId: new Types.ObjectId(userId) })
      .sort({ createdAt: -1 })
      .limit(PAST_TRIPS_CHECKED)
      .select("pickupAddress pickupLocation dropOffAddress dropOffLocation stopAddressText stopAddress")
      .lean();
    return trips.flatMap((trip) => [
      { address: trip.pickupAddress, location: trip.pickupLocation },
      { address: trip.stopAddressText, location: trip.stopAddress },
      { address: trip.dropOffAddress, location: trip.dropOffLocation },
    ]);
  } catch (error) {
    errorLogger.error("Recent addresses: reading past trips failed", error);
    return [];
  }
};
