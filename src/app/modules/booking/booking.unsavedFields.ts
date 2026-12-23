/**
 * QA 23 Dec 2026 round 8 (P0): an edit must never look saved when a requested
 * trip detail was not stored (the dashboard showed "updated" while the
 * mobility change was lost). After the save, every trip detail the request
 * asked for is compared with the saved trip; the ones that differ are
 * reported (`ignoredFields` + one warning sentence for the one toast).
 */
import { Types } from "mongoose";

/** Trip details staff edit in the trip panel, with the words the toast uses. */
export const EDITABLE_DETAIL_LABELS: Record<string, string> = {
  serviceDate: "Date",
  pickupTime: "Pickup time",
  appointmentTime: "Appointment time",
  returnTime: "Return time",
  pickupLocation: "Pickup",
  dropOffLocation: "Drop-off",
  stopAddress: "Stop",
  pickupAddress: "Pickup address",
  dropOffAddress: "Drop-off address",
  stopAddressText: "Stop address",
  mobilityRequirements: "Mobility",
  tripType: "Trip type",
  tripReason: "Trip reason",
  passengerSeats: "Passengers",
  programContext: "Program context",
  payerSource: "Payer",
  tripNote: "Driver instructions",
  internalPrivateNote: "Private note",
};

const comparable = (v: unknown): unknown => {
  if (v == null || v === "") return null;
  if (v instanceof Types.ObjectId) return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return v.trim() || null;
  if (Array.isArray(v)) return v.length ? v.map(comparable) : null;
  if (typeof v === "object") {
    const id = (v as { _id?: unknown })._id;
    if (id != null) return String(id);
  }
  return v;
};

/** The requested trip details (keys and values) of an edit request. */
export const requestedDetails = (payload: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(EDITABLE_DETAIL_LABELS)) {
    if (payload[key] !== undefined) out[key] = payload[key];
  }
  return out;
};

/** Requested details the saved trip does not have. */
export const unsavedFields = (
  requested: Record<string, unknown>,
  saved: Record<string, unknown>,
): string[] =>
  Object.keys(requested).filter(
    (key) =>
      JSON.stringify(comparable(requested[key])) !== JSON.stringify(comparable(saved[key])),
  );

/** "Mobility and Passengers were not saved." */
export const unsavedWarning = (fields: string[]): string | null => {
  if (!fields.length) return null;
  const names = fields.map((f) => EDITABLE_DETAIL_LABELS[f] ?? f);
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${list} ${names.length === 1 ? "was" : "were"} not saved.`;
};
