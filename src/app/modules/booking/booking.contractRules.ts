import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { County, countyPointGeoFilter, ICounty } from "../serviceAndTariff";
import { User } from "../user";
import { Booking } from "./booking.model";
import { clockToMinutes } from "../appApi";
import { isCountyEffective, ZoneName } from "./pricing/tripPricing";
import { effectiveFilter, riderCountyId } from "./pricing/pricingCounty";
import { eligibilityViolation } from "../riderEligibility";
import { resolveLegZone } from "./pricing/tripZone";
import { businessDateTimeToInstant, businessToday, timeZoneOf } from "../../../util/businessTime";

type LngLat = [number, number];

export type ContractRuleInput = {
  pickup: LngLat;
  dropoff: LngLat;
  stop?: LngLat;
  countyId?: string;
  userId?: string;
  serviceDate?: string;
  /** "HH:mm" or "h:mm AM/PM"; enables the advance-booking-hours check. */
  pickupTime?: string;
  tripReason?: string;
  passengerSeats?: number;
  adminOverride?: boolean;
  adminOverrideReason?: string;
  /** Editing a booking: leave it out of the daily / monthly trip counts. */
  excludeBookingId?: string;
  /**
   * Service dates of the other trips this request creates (a round trip's
   * return leg, which may be the next day). Each leg is its own trip in the
   * daily / monthly limits.
   */
  extraTripDates?: string[];
  /**
   * QA-14: called when the rules refuse the booking (before the error is
   * thrown), so a new booking attempt can notify. Quotes and edits leave it out.
   */
  onBlocked?: (blocked: BlockedBooking) => void;
};

export type BlockedBooking = {
  countyId: Types.ObjectId;
  fundingSource?: string;
  /** The rider's eligibility / authorization problem, if that was one. */
  eligibility?: string;
  limits: ("daily" | "monthly")[];
  violations: string[];
};

export type ContractRuleContext = {
  county: { _id: Types.ObjectId } & ICounty;
  zone: ZoneName;
  violations: string[];
  overridden: boolean;
};

/**
 * Trips that use up a daily / monthly limit. A cancelled trip doesn't, and
 * neither does one staff rejected: rejecting sets isApproved "rejected" and
 * leaves bookingStatus "pending" (the old filter looked for a "rejected"
 * bookingStatus, which never exists, so rejected trips still counted).
 */
const COUNTED_TRIPS = {
  bookingStatus: { $ne: "cancelled" as const },
  isApproved: { $ne: "rejected" as const },
};

const serviceDayOf = (serviceDate?: string) => {
  if (serviceDate && /^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) return serviceDate;
  return businessToday();
};

export const loadCounty = async (input: ContractRuleInput) => {
  const serviceDay = serviceDayOf(input.serviceDate);
  let countyId = input.countyId;
  // No explicit pick: the passenger's own Funding Source, never one guessed
  // from the pickup point (QA-02).
  if (!countyId || !Types.ObjectId.isValid(countyId)) {
    countyId = await riderCountyId(input.userId);
  }

  if (countyId && Types.ObjectId.isValid(countyId)) {
    const county = await County.findOne({
      _id: new Types.ObjectId(countyId),
      isActive: true,
    }).lean<({ _id: Types.ObjectId } & ICounty) | null>();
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

  // Same lookup as pricing: only a contract effective on the service day, so
  // the rules and the copay always come from the same funding source.
  const filter: Record<string, unknown> = {
    isActive: true,
    ...effectiveFilter(serviceDay),
    ...countyPointGeoFilter(input.pickup),
  };
  const county = await County.findOne(filter)
    .sort({ effectiveFrom: -1 })
    .lean<({ _id: Types.ObjectId } & ICounty) | null>();
  if (!county) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "No active pricing county covers this trip.",
    );
  }
  return county;
};

/** "Medical", "Medical or Work", "Medical, Work or Dialysis". */
const orList = (items: string[]) =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;

/**
 * QA 2026-12-22 (F): plain wording that names the county and says what to do,
 * e.g. "Personal trips are only available inside Chesterfield County. Choose
 * a Medical or Work trip, or keep the pickup and drop-off inside Chesterfield
 * County." `alternatives` = trip reasons this Funding Source allows in `zone`.
 *
 * PREVIOUS WORDING: "Booking not permitted. Personal trips outside
 * Chesterfield County are not allowed under this Funding Source policy."
 */
export const tripReasonBlockedMessage = (
  reason: string,
  zone: ZoneName,
  fundingSource?: string,
  alternatives: string[] = [],
) => {
  const name = fundingSource?.trim();
  // QA 2026-12-19: a bare "Chesterfield" read unclear; name the county.
  // Names that already say County/City/etc. stay as is.
  const area = !name
    ? "the service area"
    : /\b(county|city|parish|borough|area|region|district)$/i.test(name)
      ? name
      : `${name} County`;
  const trip = reason.trim();
  const others = alternatives.map((r) => r.trim()).filter(Boolean);
  const choose = others.length ? `Choose a ${orList(others)} trip` : "Choose another trip reason";
  return zone === "outside"
    ? `${trip} trips are only available inside ${area}. ${choose}, or keep the pickup and drop-off inside ${area}.`
    : `${trip} trips are not available inside ${area}. ${choose}.`;
};

/** 0.5 → "30 minutes", 1 → "1 hour", 1.5 → "1 hour 30 minutes". */
const formatLeadTime = (hours: number) => {
  const total = Math.round(hours * 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  const parts: string[] = [];
  if (h) parts.push(`${h} hour${h === 1 ? "" : "s"}`);
  if (m) parts.push(`${m} minute${m === 1 ? "" : "s"}`);
  return parts.join(" ") || "0 minutes";
};

const monthRange = (serviceDay: string) => {
  const [y, m] = serviceDay.split("-").map(Number);
  const start = `${y}-${String(m).padStart(2, "0")}-01`;
  const endMonth = m === 12 ? 1 : m + 1;
  const endYear = m === 12 ? y + 1 : y;
  const end = `${endYear}-${String(endMonth).padStart(2, "0")}-01`;
  return { start, end };
};

/**
 * Runs every program / eligibility rule and returns the violations without
 * throwing. Used by the booking form's live check and by the assert below.
 */
export const evaluateContractRules = async (
  input: ContractRuleInput,
): Promise<{
  county: { _id: Types.ObjectId } & ICounty;
  zone: ZoneName;
  violations: string[];
  eligibility?: string;
  limits?: ("daily" | "monthly")[];
}> => {
  const county = await loadCounty(input);
  // Same rule as pricing: inside only when the whole driving route
  // (pickup → stop → dropoff) stays inside the funding source's fences.
  const { zone } = await resolveLegZone(
    county,
    input.stop
      ? [input.pickup, input.stop, input.dropoff]
      : [input.pickup, input.dropoff],
  );
  const violations: string[] = [];
  let eligibilityProblem: string | undefined;
  const limits: ("daily" | "monthly")[] = [];
  const notThisBooking =
    input.excludeBookingId && Types.ObjectId.isValid(input.excludeBookingId)
      ? { _id: { $ne: new Types.ObjectId(input.excludeBookingId) } }
      : {};

  const eligibility = county.eligibility ?? {};
  const program = county.programRules ?? {};

  // QA-01/02: a Funding Source that requires an Authorization ID only funds
  // passengers on ITS approved list (active, in date on the service day).
  // Typing any ID is not enough, and another Funding Source's ID does not count.
  if (input.userId && eligibility.authorizationIdRequired) {
    const problem = await eligibilityViolation(
      input.userId,
      county,
      serviceDayOf(input.serviceDate),
    );
    if (problem) {
      violations.push(problem);
      eligibilityProblem = problem;
    }
  }

  const monthlyLimit = eligibility.monthlyTripLimit ?? 0;
  if (monthlyLimit > 0 && input.userId) {
    const day = serviceDayOf(input.serviceDate);
    const { start, end } = monthRange(day);
    const used = await Booking.countDocuments({
      ...notThisBooking,
      userId: new Types.ObjectId(input.userId),
      countyId: county._id,
      serviceDate: { $gte: start, $lt: end },
      ...COUNTED_TRIPS,
    });
    const extra = (input.extraTripDates ?? []).filter(
      (d) => d >= start && d < end,
    ).length;
    if (used + extra >= monthlyLimit) {
      violations.push(
        `Monthly trip limit has been reached (${monthlyLimit}).`,
      );
      limits.push("monthly");
    }
  }

  const dailyLimit = eligibility.dailyTripLimit ?? 0;
  if (dailyLimit > 0 && input.userId) {
    const day = serviceDayOf(input.serviceDate);
    const usedToday = await Booking.countDocuments({
      ...notThisBooking,
      userId: new Types.ObjectId(input.userId),
      countyId: county._id,
      serviceDate: day,
      ...COUNTED_TRIPS,
    });
    const extraToday = (input.extraTripDates ?? []).filter((d) => d === day).length;
    if (usedToday + extraToday >= dailyLimit) {
      violations.push(`Daily trip limit has been reached (${dailyLimit}).`);
      limits.push("daily");
    }
  }

  if (input.stop && program.extraStopsAllowed === false) {
    violations.push(
      "Additional stops are not permitted under this program.",
    );
  }

  const seats = input.passengerSeats ?? 1;
  const companions = Math.max(0, seats - 1);
  if (companions > 0) {
    if (program.companionsAllowed === false) {
      violations.push("Companions are not permitted under this program.");
    } else if (
      program.maximumCompanions != null &&
      companions > program.maximumCompanions
    ) {
      violations.push(
        `Maximum companions allowed is ${program.maximumCompanions}.`,
      );
    }
  }

  const advanceHours =
    zone === "inside"
      ? program.advanceBookingHoursInside ?? 0
      : program.advanceBookingHoursOutside ?? 0;
  // pickupTime is only sent for new bookings (edits leave it out), so a
  // same-day edit of an earlier trip is not refused here.
  if (input.serviceDate && input.pickupTime) {
    const minutes = clockToMinutes(input.pickupTime);
    // Pickup is wall-clock time in the business time zone, not the server's.
    const pickupAt =
      minutes == null
        ? null
        : businessDateTimeToInstant(input.serviceDate, minutes, timeZoneOf(county));
    if (pickupAt != null && pickupAt < Date.now()) {
      // Always, even when the funding source has no minimum notice.
      violations.push(
        "This pickup time has already passed. Choose a later time or date.",
      );
    } else if (pickupAt != null && advanceHours > 0) {
      const hoursBefore = (pickupAt - Date.now()) / 3_600_000;
      if (hoursBefore < advanceHours) {
        violations.push(
          `Trips ${zone} the service area must be booked at least ${formatLeadTime(advanceHours)} before pickup.`,
        );
      }
    }
  }

  const reasons = program.tripReasons ?? [];
  if (reasons.length && input.tripReason) {
    const match = reasons.find(
      (row) =>
        row.name.trim().toLowerCase() ===
        String(input.tripReason).trim().toLowerCase(),
    );
    if (!match) {
      violations.push(
        `Trip reason "${input.tripReason}" is not configured for this funding source.`,
      );
    } else {
      const permission = zone === "inside" ? match.inside : match.outside;
      if (permission === "blocked") {
        const allowedHere = reasons
          .filter((row) => (zone === "inside" ? row.inside : row.outside) !== "blocked")
          .map((row) => row.name);
        violations.push(tripReasonBlockedMessage(match.name, zone, county.name, allowedHere));
      }
    }
  }

  return { county, zone, violations, eligibility: eligibilityProblem, limits };
};

/**
 * Program / eligibility gates that must run before persisting a booking.
 * Collects all violations (PDF §21). Override allowed only when configured.
 */
export const assertContractRulesBeforePrice = async (
  input: ContractRuleInput,
): Promise<ContractRuleContext> => {
  const { county, zone, violations, eligibility: eligibilityProblem, limits } =
    await evaluateContractRules(input);
  const reportBlocked = () => {
    if (!input.onBlocked || !violations.length) return;
    try {
      input.onBlocked({
        countyId: county._id,
        fundingSource: county.name,
        eligibility: eligibilityProblem,
        limits: limits ?? [],
        violations: [...violations],
      });
    } catch {
      // A notice never changes the refusal.
    }
  };
  // QA-03: a Funding Source with trip reasons only prices / books a trip whose
  // reason is given (before, no reason = the reason check was skipped, so a
  // Personal trip outside the county could get through an API call without it).
  // Not part of the live check above: the booking form runs that before a
  // reason is picked.
  if (
    (county.programRules?.tripReasons ?? []).length &&
    !String(input.tripReason ?? "").trim()
  ) {
    violations.unshift(
      `Trip reason is required for ${county.name || "this Funding Source"}.`,
    );
  }
  const eligibility = county.eligibility ?? {};
  const allowOverride = Boolean(eligibility.allowAdminOverride);
  const wantsOverride = Boolean(input.adminOverride);
  if (violations.length && wantsOverride) {
    if (!allowOverride) {
      reportBlocked();
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        `Program rules blocked this trip and admin override is not enabled. ${violations.join(" ")}`,
      );
    }
    if (!input.adminOverrideReason?.trim()) {
      reportBlocked();
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Admin override requires a reason when program rules are violated.",
      );
    }
    return {
      county,
      zone,
      violations,
      overridden: true,
    };
  }

  if (violations.length) {
    reportBlocked();
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      violations.join(" "),
    );
  }

  return { county, zone, violations: [], overridden: false };
};

/**
 * Date rules for every occurrence of a recurring booking. The main check only
 * sees the first serviceDate, so later dates could fall past the funding
 * source's effectiveTo or over its daily / monthly trip limit.
 */
export const evaluateRecurringDates = async (params: {
  county: { _id: Types.ObjectId } & ICounty;
  userId?: string;
  dates: string[];
}): Promise<string[]> => {
  const { county, userId, dates } = params;
  const violations: string[] = [];
  if (!dates.length) return violations;

  const notEffective = dates.filter((day) => !isCountyEffective(county, day));
  if (notEffective.length) {
    const range = [county.effectiveFrom, county.effectiveTo]
      .map((d) => d || "…")
      .join(" to ");
    violations.push(
      `Funding source is not effective on ${notEffective.join(", ")} (effective ${range}).`,
    );
  }

  if (!userId || !Types.ObjectId.isValid(userId)) return violations;
  const eligibility = county.eligibility ?? {};
  const base = {
    userId: new Types.ObjectId(userId),
    countyId: county._id,
    ...COUNTED_TRIPS,
  };

  const dailyLimit = eligibility.dailyTripLimit ?? 0;
  if (dailyLimit > 0) {
    // `dates` has one entry per new trip (a round trip's two legs on the
    // same day count twice).
    const perDay = new Map<string, number>();
    for (const day of dates) perDay.set(day, (perDay.get(day) ?? 0) + 1);
    const full: string[] = [];
    for (const [day, added] of perDay) {
      const used = await Booking.countDocuments({ ...base, serviceDate: day });
      if (used + added > dailyLimit) full.push(day);
    }
    if (full.length) {
      violations.push(
        `Daily trip limit (${dailyLimit}) would be exceeded on ${full.join(", ")}.`,
      );
    }
  }

  const monthlyLimit = eligibility.monthlyTripLimit ?? 0;
  if (monthlyLimit > 0) {
    const perMonth = new Map<string, number>();
    for (const day of dates) {
      const month = day.slice(0, 7);
      perMonth.set(month, (perMonth.get(month) ?? 0) + 1);
    }
    for (const [month, added] of perMonth) {
      const { start, end } = monthRange(`${month}-01`);
      const used = await Booking.countDocuments({
        ...base,
        serviceDate: { $gte: start, $lt: end },
      });
      if (used + added > monthlyLimit) {
        violations.push(
          `Monthly trip limit (${monthlyLimit}) would be exceeded in ${month} (${used} booked + ${added} new).`,
        );
      }
    }
  }

  return violations;
};

/** After quote: enforce per-reason max miles (hard stop, not extra-mile pricing). */
export const assertMaxMilesAfterQuote = (params: {
  county: ICounty;
  zone: ZoneName;
  tripReason?: string;
  billingMileage: number;
  adminOverride?: boolean;
  adminOverrideReason?: string;
  priorViolations?: string[];
}) => {
  const reasons = params.county.programRules?.tripReasons ?? [];
  if (!reasons.length || !params.tripReason) return params.priorViolations ?? [];

  const match = reasons.find(
    (row) =>
      row.name.trim().toLowerCase() ===
      String(params.tripReason).trim().toLowerCase(),
  );
  if (!match || match.maxMiles == null || match.maxMiles <= 0) {
    return params.priorViolations ?? [];
  }

  if (params.billingMileage <= match.maxMiles) {
    return params.priorViolations ?? [];
  }

  const message = `Trip exceeds the maximum mileage (${match.maxMiles} mi) for "${match.name}".`;
  const violations = [...(params.priorViolations ?? []), message];

  if (params.adminOverride) {
    if (!params.county.eligibility?.allowAdminOverride) {
      throw new ApiError(StatusCodes.BAD_REQUEST, message);
    }
    if (!params.adminOverrideReason?.trim()) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Admin override requires a reason when mileage limit is exceeded.",
      );
    }
    return violations;
  }

  throw new ApiError(StatusCodes.BAD_REQUEST, message);
};

export const companionChargeFor = (
  county: ICounty,
  passengerSeats?: number,
) => {
  const seats = passengerSeats ?? 1;
  const companions = Math.max(0, seats - 1);
  if (companions <= 0) return 0;
  if (county.programRules?.companionsAllowed === false) return 0;
  const per = county.programRules?.companionCharge ?? 0;
  return companions * per;
};
