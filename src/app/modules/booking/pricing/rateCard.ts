import { StatusCodes } from "http-status-codes";
import ApiError from "../../../../errors/ApiErrors";
import { PricingCounty } from "./pricingCounty";
import { legacyBandsToBrackets, RateCard, ZoneName } from "./tripPricing";

export const billingClassFor = (county: PricingCounty, mobilityId?: string) => {
  if (!mobilityId || !county.mobilityBillingMap?.length) return undefined;
  const row = county.mobilityBillingMap.find((item) => {
    if (item.status === "disabled") return false;
    return String(item.mobilityId) === String(mobilityId);
  });
  return row?.billingClass;
};

const classCardCopay = (
  zoneCard: RateCard | undefined,
  billingClass?: string,
): number | undefined => {
  const classCard = billingClass
    ? zoneCard?.classRates?.find((row) => row.billingClass === billingClass)
    : undefined;
  return classCard?.passenger_copay ?? zoneCard?.passenger_copay;
};

export const rateCardFor = (
  county: PricingCounty,
  zone: ZoneName,
  billingClass?: string,
): RateCard => {
  const zoneCard = county.zonePricing?.[zone];
  // A contract configured through pricing rules must have a rate for this zone;
  // falling back to the top-level fare would silently charge the other zone's
  // price (the top-level fare is copied from the first rule).
  if (!zoneCard && county.pricingRules?.length) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `No ${zone} pricing rule is configured for this funding source. Add one in Funding Source Setup.`,
    );
  }
  const classCard = billingClass
    ? zoneCard?.classRates?.find((row) => row.billingClass === billingClass)
    : undefined;
  const selected = classCard ?? zoneCard;
  const legacyBrackets = county.mileage_brackets?.length
    ? county.mileage_brackets
    : legacyBandsToBrackets(county.mileage_based_price);
  // The funding source's "Inside copay" / "Outside copay" fields are the source
  // of truth. A passenger_copay left on zonePricing (older data, never shown in
  // the setup form) is only a fallback — otherwise it silently overrides the
  // configured outside copay.
  const configuredCopay =
    zone === "inside" ? county.passengerCopayInside : county.passengerCopayOutside;
  const zoneCopay =
    configuredCopay ?? classCardCopay(zoneCard, billingClass) ?? 0;

  if (!selected) {
    return {
      priceMethod: county.priceMethod,
      flat_rate_price: county.flat_rate_price,
      base_rate: county.base_rate ?? county.starting_fare ?? 0,
      per_mile_rate: county.per_mile_rate ?? county.per_mile_price ?? 0,
      mileage_brackets: legacyBrackets,
      initial_miles: county.initial_miles ?? 0,
      initial_charge: county.initial_charge ?? 0,
      additional_per_mile: county.additional_per_mile ?? 0,
      passenger_copay: zoneCopay,
    };
  }

  return {
    priceMethod: selected.priceMethod,
    flat_rate_price: selected.flat_rate_price ?? county.flat_rate_price,
    base_rate:
      selected.base_rate ?? county.base_rate ?? county.starting_fare ?? 0,
    per_mile_rate:
      selected.per_mile_rate ??
      county.per_mile_rate ??
      county.per_mile_price ??
      0,
    mileage_brackets: selected.mileage_brackets?.length
      ? selected.mileage_brackets
      : legacyBrackets,
    initial_miles: selected.initial_miles ?? county.initial_miles ?? 0,
    initial_charge: selected.initial_charge ?? county.initial_charge ?? 0,
    additional_per_mile:
      selected.additional_per_mile ?? county.additional_per_mile ?? 0,
    passenger_copay: zoneCopay,
  };
};
