import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../../errors/ApiErrors";
import { isRiderFullyCovered } from "../../funding_sources";
import { ICounty } from "../../serviceAndTariff";
import { countyCoversPoint, resolvePickupCounty } from "./pricingCounty";
import { billingClassFor, rateCardFor } from "./rateCard";
import { isLngLat, LngLat, measurePath } from "./tripDistance";
import {
  ChargeOutcome,
  classifyZone,
  MileageSource,
  PricedLeg,
  priceFundingSourceCharge,
  SelectedRouteMiles,
  selectBillingMileage,
  toMoney,
  ZoneName,
} from "./tripPricing";

/**
 * A driving route can't be shorter than the straight line between its points.
 * 2% slack covers the map's own rounding; anything shorter is not a real route
 * for these points (for example a route picked before an address changed).
 */
const ROUTE_SHORTER_THAN_LINE_TOLERANCE = 0.98;

export type TripQuote = {
  totalPrice: number;
  passengerCoPay: number;
  organizationContribution: number;
  fundingSourceCharge: number;
  milesPrice: number;
  mobilityTotalPrice: number;
  zoneCoPay: number;
  priceMethod?: ICounty["priceMethod"];
  countyId?: Types.ObjectId;
  zone: ZoneName;
  legs: PricedLeg[];
  calculatedRouteMileage: number | null;
  actualGpsMileage: number | null;
  straightLineMileage: number;
  billingMileage: number;
  billingMileageSource: string;
  cancellationOutcome: ChargeOutcome;
  noShowOutcome: ChargeOutcome;
};

/** Prices a trip (both legs for a round trip) from the rider's county tariff. */
export const getTripPrice = async (input: {
  pickup: LngLat;
  dropoff: LngLat;
  stop?: LngLat;
  countyId?: string;
  userId?: string;
  tripType: "one-way" | "round-trip";
  mobilityRequirements?: string;
  serviceDate?: string;
  actualGpsMileage?: number | null;
  /** Staff only: driving miles of the route picked on the booking map. */
  selectedRouteMiles?: SelectedRouteMiles;
}): Promise<TripQuote> => {
  if (!isLngLat(input.pickup) || !isLngLat(input.dropoff)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Pickup and dropoff must be [longitude, latitude].",
    );
  }
  if (input.stop && !isLngLat(input.stop)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Stop must be [longitude, latitude].",
    );
  }

  const pickupCounty = await resolvePickupCounty(input);
  if (!pickupCounty) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "No active pricing county covers this trip.",
    );
  }

  const pickupInside = Boolean(
    await countyCoversPoint(pickupCounty._id, input.pickup),
  );
  const dropoffInside = Boolean(
    await countyCoversPoint(pickupCounty._id, input.dropoff),
  );
  // A stop outside the service area makes the outbound leg "outside" even when
  // pickup and dropoff are both inside (you still travelled out of the area).
  const stopInside = input.stop
    ? Boolean(await countyCoversPoint(pickupCounty._id, input.stop))
    : true;
  const outboundZone = classifyZone(pickupInside && stopInside, dropoffInside);
  // Return leg runs dropoff → pickup (no stop). Inside only when BOTH ends are
  // inside, so Inside → Outside → back is "outside" on both legs.
  const returnZone = classifyZone(dropoffInside, pickupInside);
  const billingClass = billingClassFor(
    pickupCounty,
    input.mobilityRequirements,
  );
  const mileageSource: MileageSource =
    pickupCounty.mileageSource ?? "straight_line";
  const rounding = pickupCounty.mileageRounding ?? "none";
  const precision = pickupCounty.mileagePrecision ?? 2;
  const gps =
    input.actualGpsMileage != null && Number.isFinite(input.actualGpsMileage)
      ? input.actualGpsMileage
      : null;
  // "actual_gps" has no GPS yet at booking time, so the estimate uses the
  // driving route too (it used to drop to a straight line).
  const wantRoute =
    mileageSource === "calculated_route" ||
    (mileageSource === "actual_gps" && gps == null);

  const paths: {
    leg: PricedLeg["leg"];
    zone: ZoneName;
    points: LngLat[];
    gps: number | null;
    selected: number | null;
  }[] = [
    {
      leg: "outbound",
      zone: outboundZone,
      points: input.stop
        ? [input.pickup, input.stop, input.dropoff]
        : [input.pickup, input.dropoff],
      gps: input.tripType === "round-trip" ? null : gps,
      selected: input.selectedRouteMiles?.outbound ?? null,
    },
  ];
  if (input.tripType === "round-trip") {
    paths.push({
      leg: "return",
      zone: returnZone,
      points: [input.dropoff, input.pickup],
      gps: null,
      selected: input.selectedRouteMiles?.return ?? null,
    });
  }
  if (input.tripType === "one-way") {
    paths[0].gps = gps;
  } else if (gps != null) {
    paths[0].gps = gps;
  }

  const legs: PricedLeg[] = [];
  for (const path of paths) {
    // A route picked on the map already is the driving distance, so the
    // server's own route lookup is skipped for that leg.
    const measured = await measurePath(
      path.points,
      wantRoute && path.selected == null,
    );
    if (
      path.selected != null &&
      path.selected <
        measured.straightLineMileage * ROUTE_SHORTER_THAN_LINE_TOLERANCE
    ) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        `The selected ${path.leg} route (${path.selected.toFixed(2)} mi) is shorter than the straight-line distance (${measured.straightLineMileage.toFixed(2)} mi). Select the route again.`,
      );
    }
    const selected = selectBillingMileage({
      source: mileageSource,
      calculatedRouteMileage: measured.calculatedRouteMileage,
      actualGpsMileage: path.gps,
      straightLineMileage: measured.straightLineMileage,
      selectedRouteMileage: path.selected,
    });
    const card = rateCardFor(pickupCounty, path.zone, billingClass);
    const priced = priceFundingSourceCharge(
      card,
      selected.billingMileage,
      rounding,
      precision,
    );
    legs.push({
      leg: path.leg,
      zone: path.zone,
      billingClass,
      priceMethod: card.priceMethod,
      straightLineMileage: Number(measured.straightLineMileage.toFixed(4)),
      calculatedRouteMileage: measured.calculatedRouteMileage ?? path.selected,
      billingMileage: priced.billingMileage,
      billingMileageSource: selected.billingMileageSource,
      fundingSourceCharge: priced.charge,
      passengerCoPay: toMoney(card.passenger_copay ?? 0),
    });
  }

  // 100% free rider: the passenger pays nothing. The funding-source share is
  // unchanged, so totalPrice drops by the co-pay.
  if (await isRiderFullyCovered(input.userId, pickupCounty._id)) {
    for (const leg of legs) leg.passengerCoPay = 0;
  }

  const fundingSourceCharge = toMoney(
    legs.reduce((sum, leg) => sum + leg.fundingSourceCharge, 0),
  );
  const passengerCoPay = toMoney(
    legs.reduce((sum, leg) => sum + leg.passengerCoPay, 0),
  );
  const straightLineMileage = legs.reduce(
    (sum, leg) => sum + leg.straightLineMileage,
    0,
  );
  const routeValues = legs.map((leg) => leg.calculatedRouteMileage);
  const calculatedRouteMileage = routeValues.every((value) => value != null)
    ? routeValues.reduce<number>((sum, value) => sum + (value ?? 0), 0)
    : null;

  // MD / IBooking: org = FS charge; totalPrice = org + copay (copay not subtracted from FS)
  const organizationContribution = fundingSourceCharge;
  return {
    fundingSourceCharge,
    organizationContribution,
    passengerCoPay,
    totalPrice: toMoney(organizationContribution + passengerCoPay),
    milesPrice: Number(
      legs.reduce((sum, leg) => sum + leg.billingMileage, 0).toFixed(2),
    ),
    mobilityTotalPrice: 0,
    zoneCoPay: passengerCoPay,
    priceMethod: legs[0]?.priceMethod,
    countyId: pickupCounty._id,
    zone: outboundZone,
    legs,
    calculatedRouteMileage,
    actualGpsMileage: gps,
    straightLineMileage: Number(straightLineMileage.toFixed(4)),
    billingMileage: Number(
      legs.reduce((sum, leg) => sum + leg.billingMileage, 0).toFixed(4),
    ),
    billingMileageSource: legs[0]?.billingMileageSource ?? mileageSource,
    cancellationOutcome: pickupCounty.chargeRules?.cancellation ?? "both",
    noShowOutcome: pickupCounty.chargeRules?.noShow ?? "both",
  };
};
