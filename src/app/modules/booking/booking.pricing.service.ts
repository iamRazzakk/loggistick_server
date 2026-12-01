/** Fare quote for the booking form. */
import { getTripPrice } from "./pricing/tripQuote";
import {
  assertContractRulesBeforePrice,
  assertMaxMilesAfterQuote,
  companionChargeFor,
} from "./booking.contractRules";
import { toMoney } from "./pricing/tripPricing";

export const calculateTotalTripPrice = async (
  pickupLocation: [number, number],
  dropoffLocation: [number, number],
  stopAddress?: [number, number],
  tripType: "one-way" | "round-trip" = "one-way",
  mobilityRequirements?: string,
  countyId?: string,
  userId?: string,
  serviceDate?: string,
  actualGpsMileage?: number,
  tripReason?: string,
  passengerSeats?: number,
  adminOverride?: boolean,
  adminOverrideReason?: string,
) => {
  const rules = await assertContractRulesBeforePrice({
    pickup: pickupLocation,
    dropoff: dropoffLocation,
    stop: stopAddress,
    countyId,
    userId,
    serviceDate,
    tripReason,
    passengerSeats,
    adminOverride,
    adminOverrideReason,
  });
  const quote = await getTripPrice({
    pickup: pickupLocation,
    dropoff: dropoffLocation,
    stop: stopAddress,
    countyId: countyId ?? String(rules.county._id),
    userId,
    tripType,
    mobilityRequirements,
    serviceDate,
    actualGpsMileage,
  });
  assertMaxMilesAfterQuote({
    county: rules.county,
    zone: quote.zone,
    tripReason,
    billingMileage: quote.billingMileage,
    adminOverride,
    adminOverrideReason,
    priorViolations: rules.violations,
  });
  const companionFee = companionChargeFor(rules.county, passengerSeats);
  if (companionFee > 0) {
    quote.fundingSourceCharge = toMoney(
      quote.fundingSourceCharge + companionFee,
    );
    quote.organizationContribution = quote.fundingSourceCharge;
    quote.totalPrice = toMoney(
      quote.organizationContribution + quote.passengerCoPay,
    );
  }
  return quote;
};
