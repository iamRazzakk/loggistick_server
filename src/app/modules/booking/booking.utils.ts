import { format } from "date-fns";
import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { countyPointGeoFilter } from "../serviceAndTariff/counties/counties.geofence.utils";
import { ICounty } from "../serviceAndTariff/counties/counties.interface";
import { County } from "../serviceAndTariff/counties/counties.model";
import { Booking } from "./booking.model";
import { User } from "../user/user.model";
import { isRiderFullyCovered } from "../funding_sources/fundingCoverage";
import stripe from "../../../config/stripe";
import config from "../../../config";
import { IBooking } from "./booking.interface";
import { errorLogger } from "../../../shared/logger";
import {
  chargeSavedCard,
  createCopayCheckoutSession,
  expireCheckoutSession,
  getOrCreateStripeCustomer,
} from "../../../helpers/stripeCopay";
import {
  ChargeOutcome,
  MileageSource,
  PricedLeg,
  RateCard,
  ZoneName,
  applyChargeOutcome,
  classifyZone,
  isCountyEffective,
  legacyBandsToBrackets,
  priceFundingSourceCharge,
  selectBillingMileage,
  toMoney,
} from "./pricing/tripPricing";

type LngLat = [number, number];

const EARTH_RADIUS_MILES = 3958.8;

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

const isLngLat = (value: LngLat) =>
  Array.isArray(value) &&
  value.length === 2 &&
  Number.isFinite(value[0]) &&
  Number.isFinite(value[1]);

const milesBetween = (from: LngLat, to: LngLat) => {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(to[1] - from[1]);
  const dLng = toRad(to[0] - from[0]);
  const lat1 = toRad(from[1]);
  const lat2 = toRad(to[1]);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_MILES * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
};

const straightLineMiles = (points: LngLat[]) => {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    total += milesBetween(points[i - 1], points[i]);
  }
  return total;
};

const drivingMiles = async (from: LngLat, to: LngLat) => {
  const key = config.googleMapApi?.apiKey;
  if (!key) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const origin = `${from[1]},${from[0]}`;
    const destination = `${to[1]},${to[0]}`;
    const url =
      "https://maps.googleapis.com/maps/api/distancematrix/json" +
      `?origins=${encodeURIComponent(origin)}` +
      `&destinations=${encodeURIComponent(destination)}` +
      `&units=imperial&key=${encodeURIComponent(key)}`;
    const response = await fetch(url, { signal: controller.signal });
    const body = (await response.json()) as {
      rows?: {
        elements?: { status?: string; distance?: { value?: number } }[];
      }[];
    };
    const element = body.rows?.[0]?.elements?.[0];
    if (
      element?.status !== "OK" ||
      typeof element.distance?.value !== "number"
    ) {
      return null;
    }
    return element.distance.value / 1609.344;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

const measurePath = async (points: LngLat[], wantRoute: boolean) => {
  const straightLineMileage = straightLineMiles(points);
  if (!wantRoute) {
    return {
      straightLineMileage,
      calculatedRouteMileage: null as number | null,
    };
  }
  let route = 0;
  for (let i = 1; i < points.length; i += 1) {
    const driven = await drivingMiles(points[i - 1], points[i]);
    if (driven == null) {
      return { straightLineMileage, calculatedRouteMileage: null };
    }
    route += driven;
  }
  return { straightLineMileage, calculatedRouteMileage: route };
};

type PricingCounty = { _id: Types.ObjectId } & ICounty;

const serviceDayOf = (serviceDate?: string) => {
  if (serviceDate && /^\d{4}-\d{2}-\d{2}$/.test(serviceDate))
    return serviceDate;
  return new Date().toISOString().slice(0, 10);
};

const effectiveFilter = (serviceDay: string) => ({
  $and: [
    {
      $or: [
        { effectiveFrom: { $exists: false } },
        { effectiveFrom: null },
        { effectiveFrom: "" },
        { effectiveFrom: { $lte: serviceDay } },
      ],
    },
    {
      $or: [
        { effectiveTo: { $exists: false } },
        { effectiveTo: null },
        { effectiveTo: "" },
        { effectiveTo: { $gte: serviceDay } },
      ],
    },
  ],
});

const findCountyForPoint = (point: LngLat, serviceDay: string) => {
  const filter: Record<string, unknown> = {
    isActive: true,
    ...effectiveFilter(serviceDay),
    ...countyPointGeoFilter(point),
  };
  return County.findOne(filter)
    .sort({ effectiveFrom: -1 })
    .lean<PricingCounty>();
};

const loadActiveCounty = (countyId: string) =>
  County.findOne({
    _id: new Types.ObjectId(countyId),
    isActive: true,
  }).lean<PricingCounty>();

/**
 * countyId, when sent, selects the tariff.
 * Otherwise the rider id is used to read User.county.
 * Geo lookup stays only when neither id resolves a county.
 */
const resolvePickupCounty = async (input: {
  pickup: LngLat;
  countyId?: string;
  userId?: string;
  serviceDate?: string;
}) => {
  const serviceDay = serviceDayOf(input.serviceDate);
  let countyId = input.countyId;
  if (
    (!countyId || !Types.ObjectId.isValid(countyId)) &&
    input.userId &&
    Types.ObjectId.isValid(input.userId)
  ) {
    const rider = await User.findById(input.userId).select("county").lean();
    if (rider?.county) countyId = String(rider.county);
  }

  if (countyId && Types.ObjectId.isValid(countyId)) {
    const county = await loadActiveCounty(countyId);
    if (!county) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Active county not found for this rider.",
      );
    }
    if (!isCountyEffective(county, serviceDay)) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Pricing county is not effective on this service date.",
      );
    }
    return county;
  }

  return findCountyForPoint(input.pickup, serviceDay);
};

const countyCoversPoint = (countyId: Types.ObjectId, point: LngLat) =>
  County.exists({
    _id: countyId,
    isActive: true,
    ...countyPointGeoFilter(point),
  });

const billingClassFor = (county: PricingCounty, mobilityId?: string) => {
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

const rateCardFor = (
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

/**
 * True when the rider pays no passenger co-pay: marked exempt by an admin, or
 * their funding source is 100% free. `countyId` is the trip's county, used
 * only when the rider has no county of their own.
 */
export const isCoPayExemptRider = (userId?: unknown, countyId?: unknown) =>
  isRiderFullyCovered(userId, countyId);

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
  const wantRoute = mileageSource === "calculated_route";
  const gps =
    input.actualGpsMileage != null && Number.isFinite(input.actualGpsMileage)
      ? input.actualGpsMileage
      : null;

  const paths: {
    leg: PricedLeg["leg"];
    zone: ZoneName;
    points: LngLat[];
    gps: number | null;
  }[] = [
    {
      leg: "outbound",
      zone: outboundZone,
      points: input.stop
        ? [input.pickup, input.stop, input.dropoff]
        : [input.pickup, input.dropoff],
      gps: input.tripType === "round-trip" ? null : gps,
    },
  ];
  if (input.tripType === "round-trip") {
    paths.push({
      leg: "return",
      zone: returnZone,
      points: [input.dropoff, input.pickup],
      gps: null,
    });
  }
  if (input.tripType === "one-way") {
    paths[0].gps = gps;
  } else if (gps != null) {
    paths[0].gps = gps;
  }

  const legs: PricedLeg[] = [];
  for (const path of paths) {
    const measured = await measurePath(path.points, wantRoute);
    const selected = selectBillingMileage({
      source: mileageSource,
      calculatedRouteMileage: measured.calculatedRouteMileage,
      actualGpsMileage: path.gps,
      straightLineMileage: measured.straightLineMileage,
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
      calculatedRouteMileage: measured.calculatedRouteMileage,
      billingMileage: priced.billingMileage,
      billingMileageSource: selected.billingMileageSource,
      fundingSourceCharge: priced.charge,
      passengerCoPay: toMoney(card.passenger_copay ?? 0),
    });
  }

  // 100% free rider: the passenger pays nothing. The funding-source share is
  // unchanged, so totalPrice drops by the co-pay.
  if (await isCoPayExemptRider(input.userId, pickupCounty._id)) {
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

const FARE_KEYS = [
  "totalPrice",
  "organizationContribution",
  "pricingLegs",
  "fundingSourceCharge",
] as const;

/** Passenger responses keep `price` (the co-pay) and drop the funding-source fare. */
/**
 * Super-admin-only status. Stored on every booking as "completed"
 * (`adminStatus`, select: false). Only super admin ever receives it.
 */
export const ADMIN_STATUS = "completed" as const;

export const presentBookingForViewer = <T>(booking: T, role?: string): T => {
  if (!booking || Array.isArray(booking) || typeof booking !== "object") {
    return booking;
  }
  const copy: Record<string, unknown> = { ...(booking as Record<string, unknown>) };
  if (role === USER_ROLES.SUPER_ADMIN) {
    copy.adminStatus = copy.adminStatus ?? ADMIN_STATUS;
    return copy as T;
  }
  delete copy.adminStatus;
  if (role !== USER_ROLES.USER) return copy as T;
  for (const key of FARE_KEYS) delete copy[key];
  if (copy.passengerCoPay != null) copy.price = copy.passengerCoPay;
  return copy as T;
};

export const presentBookingsForViewer = <T>(data: T, role?: string): T => {
  if (data == null) return data;
  if (Array.isArray(data)) {
    return data.map((item) => presentBookingForViewer(item, role)) as T;
  }
  return presentBookingForViewer(data, role);
};

export const presentQuoteForViewer = (quote: TripQuote, role?: string) => {
  if (role !== USER_ROLES.USER) return quote;
  return {
    passengerCoPay: quote.passengerCoPay,
    price: quote.passengerCoPay,
    zone: quote.zone,
  };
};

export const toBookingErrorMessage = (error: unknown) => {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (message.toLowerCase().includes("timed out")) {
    return "Recurring booking creation is taking too long. Please try a shorter date range.";
  }
  return message || "Failed to create recurring bookings. Please try again.";
};

const coPayAmount = (booking: { passengerCoPay?: number; price?: number }) =>
  booking.passengerCoPay ?? booking.price ?? 0;

/**
 * Charge only the passenger co-pay.
 * First trip: Stripe Checkout saves the card on the rider's Stripe Customer.
 * Later trips: charge that card in place. Fall back to Checkout if Stripe needs
 * authentication or the saved card cannot be used.
 */
export const handlePayment = async (id: string) => {
  const existing = await Booking.findById(id).select(
    "price passengerCoPay userId countyId bookingStatus paymentStatus stripeCheckoutSessionId",
  );
  if (!existing) throw new ApiError(StatusCodes.NOT_FOUND, "Booking not found");
  if (existing.bookingStatus !== "trip-completed") {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Co-pay can be collected only after the passenger is completed the trip",
    );
  }
  if (existing.paymentStatus === "paid") {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Passenger co-pay is already paid",
    );
  }

  const amount = (await isCoPayExemptRider(existing.userId, existing.countyId))
    ? 0
    : coPayAmount(existing);
  if (amount <= 0) {
    // Nothing to collect: close the trip the same way a paid co-pay does.
    existing.paymentStatus = "paid";
    existing.bookingStatus = "completed";
    await existing.save();
    return { booking: existing.toObject(), checkoutUrl: null as string | null };
  }

  const rider = await User.findById(existing.userId)
    .select(
      "email firstName middleName lastName stripeCustomerId stripeDefaultPaymentMethodId",
    )
    .lean();
  if (!rider?.email)
    throw new ApiError(StatusCodes.NOT_FOUND, "Rider email not found");

  const customerId = await getOrCreateStripeCustomer(rider);
  const userId = String(existing.userId);

  if (rider.stripeDefaultPaymentMethodId) {
    await expireCheckoutSession(existing.stripeCheckoutSessionId);
    existing.stripeCheckoutSessionId = undefined;
    const paid = await chargeSavedCard({
      bookingId: id,
      amount,
      customerId,
      paymentMethodId: rider.stripeDefaultPaymentMethodId,
      userId,
    });
    if (paid) {
      return { booking: paid.toObject(), checkoutUrl: null as string | null };
    }
  }

  if (existing.stripeCheckoutSessionId) {
    try {
      const open = await stripe.checkout.sessions.retrieve(
        existing.stripeCheckoutSessionId,
      );
      if (open.status === "open" && open.url && open.customer) {
        return { booking: existing.toObject(), checkoutUrl: open.url };
      }
    } catch {
      // The old session cannot be reused. A new one is created below.
    }
  }

  const session = await createCopayCheckoutSession({
    bookingId: id,
    amount,
    customerId,
    userId,
  });

  existing.stripeCheckoutSessionId = session.id;
  existing.paymentStatus = "pending";
  await existing.save();

  return { booking: existing.toObject(), checkoutUrl: session.url };
};

/**
 * Collect the passenger co-pay when the driver taps "I've Arrived".
 * - 100% free rider or zero co-pay: marked paid, no Stripe call.
 * - Saved card: charged off-session right away.
 * - No card, or the charge fails: payment stays open. The trip goes on, and
 *   the rider can still pay from the app ("Pay now") after drop-off.
 * Never throws: a payment problem must not stop the driver.
 */
export const chargeCopayOnArrival = async (id: string) => {
  try {
    const booking = await Booking.findById(id).select(
      "price passengerCoPay userId countyId paymentStatus stripeCheckoutSessionId",
    );
    if (!booking || booking.paymentStatus === "paid") return;

    const amount = (await isCoPayExemptRider(booking.userId, booking.countyId))
      ? 0
      : coPayAmount(booking);
    if (amount <= 0) {
      await Booking.updateOne(
        { _id: id, paymentStatus: { $ne: "paid" } },
        { $set: { paymentStatus: "paid" } },
      );
      return;
    }

    const rider = await User.findById(booking.userId)
      .select(
        "email firstName middleName lastName stripeCustomerId stripeDefaultPaymentMethodId",
      )
      .lean();
    if (!rider?.email || !rider.stripeDefaultPaymentMethodId) return;

    const customerId = await getOrCreateStripeCustomer(rider);
    await expireCheckoutSession(booking.stripeCheckoutSessionId);
    const paid = await chargeSavedCard({
      bookingId: id,
      amount,
      customerId,
      paymentMethodId: rider.stripeDefaultPaymentMethodId,
      userId: String(booking.userId),
    });
    if (!paid) {
      await Booking.updateOne(
        { _id: id, paymentStatus: { $ne: "paid" } },
        {
          $set: { paymentStatus: "failed" },
          $unset: { stripeCheckoutSessionId: 1 },
        },
      );
    }
  } catch (error) {
    errorLogger.error(`Co-pay charge on arrival failed for booking ${id}`, error);
  }
};

export const userDisplayName = (
  user?: {
    firstName?: string;
    middleName?: string;
    lastName?: string;
  } | null,
) =>
  [user?.firstName, user?.middleName, user?.lastName]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ") || "A rider";

const formatBookingDate = (value?: string) => {
  if (!value) return "";
  const isoDate = value.trim().slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (match) {
    return format(
      new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
      "MMM d, yyyy",
    );
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return format(parsed, "MMM d, yyyy");
};

export const pendingBookingNotificationCopy = (
  rider: {
    firstName?: string;
    middleName?: string;
    lastName?: string;
  } | null,
  booking: Pick<
    IBooking,
    | "pickupTime"
    | "appointmentTime"
    | "serviceDate"
    | "endDate"
    | "recurringBooking"
  >,
) => {
  const name = userDisplayName(rider);
  const pickupTime = booking.pickupTime?.trim();
  const appointmentTime = booking.appointmentTime?.trim();
  const startDate = formatBookingDate(booking.serviceDate);
  const endDate = formatBookingDate(booking.endDate);

  return {
    text: `${name} booked a new trip`,
    description:
      booking.recurringBooking && endDate
        ? `${name} booked a trip at ${pickupTime} from ${startDate} to ${endDate}.`
        : `${name} booked a trip from ${pickupTime} to ${appointmentTime}.`,
  };
};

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
