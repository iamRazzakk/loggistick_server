/**
 * "Complete manually" (cancelled / no-show -> completed), decision 24 Dec 2026
 * (EB4DEC, 29B994: completed after a no-show, still $0.00):
 * - the trip needs a driver and can't be in the future;
 * - the quote saved when it was cancelled / marked no-show comes back;
 * - an unpaid co-pay is shown as owed; no card is charged.
 * PREVIOUS BEHAVIOUR: the $0 / fee fare stayed, with no driver or date check.
 */
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { businessToday } from "../../../util/businessTime";
import { formatTripNumber } from "../../../util/tripNumber";
import type { IBooking } from "./booking.interface";

type Trip = Partial<
  Pick<
    IBooking,
    "driverId" | "serviceDate" | "originalQuote" | "totalPrice" | "passengerCoPay" | "paymentStatus"
  >
> & { _id?: unknown };

export const assertCanCompleteManually = (
  existing: Trip,
  payload: { driverId?: unknown; serviceDate?: string },
  today = businessToday(),
): void => {
  const trip = `#${formatTripNumber(existing._id)}`;
  if (!(payload.driverId === undefined ? existing.driverId : payload.driverId)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `${trip} has no driver, so it can't be completed. An administrator can add the driver in Edit Details first.`,
    );
  }
  if (String(payload.serviceDate ?? existing.serviceDate ?? "") > today) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `${trip} is scheduled for a future date, so it can't be completed yet.`,
    );
  }
};

const dollars = (n: number) => `$${n.toFixed(2)}`;

/** Fare to save with the completion. `collected` = co-pay money already taken. */
export const fareOnManualComplete = (
  existing: Trip,
  collected: number,
): { fare: Partial<IBooking>; warning?: string } => {
  const quote = existing.originalQuote;
  if (!quote) {
    return (existing.totalPrice ?? 0) > 0
      ? { fare: {} }
      : { fare: {}, warning: "This trip has no saved original price, so its total stays $0.00. Please check the fare." };
  }
  const copay = quote.passengerCoPay ?? 0;
  const paid =
    copay <= 0 ||
    collected >= copay ||
    (existing.paymentStatus === "paid" && (existing.passengerCoPay ?? 0) >= copay);
  return {
    fare: {
      totalPrice: quote.totalPrice ?? 0,
      passengerCoPay: copay,
      organizationContribution: quote.organizationContribution ?? 0,
      paymentStatus: paid ? "paid" : "pending",
    },
    ...(!paid && collected > 0
      ? { warning: `${dollars(collected)} was already collected from the rider; only ${dollars(copay - collected)} of the co-pay is left.` }
      : {}),
  };
};
