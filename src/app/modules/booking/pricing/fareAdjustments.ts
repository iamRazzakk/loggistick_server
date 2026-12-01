import { IBooking } from "../booking.interface";
import { TripQuote } from "./tripQuote";
import { applyChargeOutcome, ChargeOutcome, toMoney } from "./tripPricing";

/** Copies a server-side quote onto a booking payload before it is saved. */
export const applyServerFare = (
  payload: Partial<IBooking>,
  quote: TripQuote,
) => {
  // Persist MD-aligned money fields:
  // organizationContribution = FS charge (copay is NOT subtracted from it)
  // passengerCoPay = rider copay
  // totalPrice = org share + copay
  const organizationContribution = toMoney(quote.fundingSourceCharge);
  const passengerCoPay = toMoney(quote.passengerCoPay);
  payload.organizationContribution = organizationContribution;
  payload.passengerCoPay = passengerCoPay;
  payload.totalPrice = toMoney(organizationContribution + passengerCoPay);
  payload.paymentStatus = passengerCoPay <= 0 ? "paid" : "pending";
  payload.calculatedRouteMileage = quote.calculatedRouteMileage;
  payload.actualGpsMileage = quote.actualGpsMileage;
  payload.straightLineMileage = quote.straightLineMileage;
  payload.billingMileage = quote.billingMileage;
  payload.billingMileageSource = quote.billingMileageSource;
  payload.pricingLegs = quote.legs;
  payload.cancellationOutcome = quote.cancellationOutcome;
  payload.noShowOutcome = quote.noShowOutcome;
  payload.countyId = quote.countyId;
};

export const fareAfterChargeOutcome = (
  fundingSourceCharge: number,
  passengerCopay: number,
  outcome: ChargeOutcome,
) => {
  const applied = applyChargeOutcome(
    fundingSourceCharge,
    passengerCopay,
    outcome,
  );
  const organizationContribution = toMoney(applied.fundingSourceCharge);
  const copay = toMoney(applied.passengerCopay);
  return {
    organizationContribution,
    passengerCoPay: copay,
    totalPrice: toMoney(organizationContribution + copay),
    paymentStatus: (copay <= 0 ? "paid" : "pending") as "paid" | "pending",
  };
};
