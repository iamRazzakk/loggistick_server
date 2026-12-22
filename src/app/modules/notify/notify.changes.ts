/**
 * N-21 / N-22: say what changed ("pickup time 10:30 AM → 11:00 AM") instead
 * of only "Trip #X updated".
 */
import { usDate } from "./notify.vars";

type TripFields = {
  serviceDate?: string;
  pickupTime?: string;
  appointmentTime?: string;
  pickupAddress?: string;
  dropOffAddress?: string;
  returnTime?: string;
};

const FIELDS: [keyof TripFields, string, (v?: string) => string][] = [
  ["serviceDate", "date", (v) => usDate(v)],
  ["pickupTime", "pickup time", (v) => v ?? ""],
  ["appointmentTime", "appointment time", (v) => v ?? ""],
  ["pickupAddress", "pickup address", (v) => v ?? ""],
  ["dropOffAddress", "drop-off address", (v) => v ?? ""],
  ["returnTime", "return time", (v) => v ?? ""],
];

/** "" when nothing the rider cares about changed. */
export const describeTripChanges = (before: TripFields, after: TripFields) =>
  FIELDS.filter(([k]) => (before?.[k] ?? "") !== (after?.[k] ?? "") && after?.[k] !== undefined)
    .map(([k, label, fmt]) => {
      const from = fmt(before?.[k]);
      const to = fmt(after?.[k]);
      return from ? `${label} ${from} → ${to}` : `${label} ${to}`;
    })
    .join("; ");
