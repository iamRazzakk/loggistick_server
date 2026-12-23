/**
 * Client 23 Dec 2026 (item 2): a trip whose rider co-pay is $0 is stored as
 * paymentStatus "paid" (so payment gating, reminders and the apps treat it as
 * settled), but nothing was collected. Staff see "Nothing Owed" there, never
 * "Paid". The stored value is unchanged: this is a display label only.
 *
 * Known limit: a co-pay charged on arrival and then dropped to $0 by a
 * cancel / no-show outcome also reads "Nothing Owed" (the booking alone does
 * not say a Payment row exists).
 */

export type PaymentLabel = "Nothing Owed" | "Paid" | "Pending" | "Failed";

type PaymentFields = {
  paymentStatus?: unknown;
  passengerCoPay?: unknown;
  /** Legacy co-pay field on old bookings. */
  price?: unknown;
};

const copayOf = (b: PaymentFields) => {
  const raw = b.passengerCoPay ?? b.price;
  const n = Number(raw ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Stored "paid" with a $0 co-pay: nothing was ever owed by the rider. */
export const isNothingOwed = (b: PaymentFields | null | undefined) =>
  Boolean(b) && b!.paymentStatus === "paid" && copayOf(b!) <= 0;

/** Staff-facing words for a booking's payment state ("" when unknown). */
export const paymentLabelOf = (
  b: PaymentFields | null | undefined,
): PaymentLabel | "" => {
  if (!b) return "";
  if (isNothingOwed(b)) return "Nothing Owed";
  switch (b.paymentStatus) {
    case "paid":
      return "Paid";
    case "pending":
      return "Pending";
    case "failed":
      return "Failed";
    default:
      return "";
  }
};

/** Lower-case value for the audit trail ("Payment: pending → nothing owed"). */
export const auditPaymentValue = (
  status: unknown,
  b: PaymentFields | null | undefined,
): unknown =>
  status === "paid" && isNothingOwed({ ...(b ?? {}), paymentStatus: status })
    ? "nothing owed"
    : status;
