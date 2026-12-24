/**
 * QA 24 Dec 2026: an outbound leg keeps the return time typed at booking, so a
 * Will Call return activated later showed none (and a moved one the old time).
 * The return leg's own pickup is the time to show. Display only, never saved.
 */
import { clockToMinutes } from "../appApi";
import { Booking } from "./booking.model";

export type ReturnTimeRow = { legRole?: string; linkedLegId?: unknown; returnTime?: string };

/** Sets `returnTime` on the outbound legs of the rows, in one lookup. */
export const showReturnLegTime = async (trips: readonly unknown[]): Promise<void> => {
  const outbound = (trips as ReturnTimeRow[]).filter(
    (t) => t?.legRole === "outbound" && t.linkedLegId,
  );
  if (!outbound.length) return;
  const legs = (await Booking.find({ _id: { $in: outbound.map((t) => t.linkedLegId) } })
    .select("pickupTime")
    .lean()) as unknown as { _id: unknown; pickupTime?: string }[];
  const timeOf = new Map(legs.map((l) => [String(l._id), String(l.pickupTime ?? "")]));
  for (const trip of outbound) {
    const time = timeOf.get(String(trip.linkedLegId));
    if (time === undefined) continue; // return leg not found: keep what is saved
    // "WILL CALL" has no time yet.
    trip.returnTime = clockToMinutes(time) == null ? undefined : time;
  }
};
