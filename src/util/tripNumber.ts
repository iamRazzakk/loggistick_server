/**
 * The one trip-number format used in every generated text (notifications,
 * emails, SMS, logs, exports): "LOGISS-30D91E" — the last 6 characters of the
 * booking id, upper case. Callers add the leading "#" where the copy shows it.
 *
 * Accepts an id, an ObjectId, or a populated document with `_id`.
 */
export const formatTripNumber = (bookingId: unknown): string => {
  if (bookingId == null) return "";
  const nested = (bookingId as { _id?: unknown })._id;
  const raw = String(nested ?? bookingId).trim();
  const short = raw.slice(-6).toUpperCase();
  return short ? `LOGISS-${short}` : "";
};
