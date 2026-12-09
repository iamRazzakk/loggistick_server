// End-to-end inside/outside fare checks: the funding source is built exactly
// like Funding Source Setup saves it (pricingRules → zonePricing + top-level
// fare from the first rule), then priced with getTripPrice.
// Scenario under test: pickup INSIDE the service area, dropoff OUTSIDE.

import type { IPricingRule } from "../../src/app/modules/serviceAndTariff/counties/counties.interface";

const HOME_A: [number, number] = [-77.59, 37.42];
const HOME_B: [number, number] = [-77.62, 37.45];
const AWAY: [number, number] = [-77.3, 37.6]; // ~20 mi away, outside the box

const insideHome = ([lng, lat]: [number, number]) =>
  lng > -77.8 && lng < -77.4 && lat > 37.2 && lat < 37.5;

const pointFromFilter = (filter: any): [number, number] =>
  filter.$or[0].geofences.$elemMatch.geometry.$geoIntersects.$geometry.coordinates;

const COUNTY_ID = "64b7f0c2a1b2c3d4e5f60718";
const MOBILITY = "64b7f0c2a1b2c3d4e5f60799";
let county: any;

jest.mock("../../src/app/modules/serviceAndTariff/counties/counties.model", () => ({
  County: {
    findOne: jest.fn(() => ({
      sort: () => ({ lean: async () => county }),
      lean: async () => county,
    })),
    exists: jest.fn(async (filter: any) =>
      insideHome(pointFromFilter(filter)) ? { _id: COUNTY_ID } : null,
    ),
  },
}));
// Route = straight line through the points (no Google key in tests).
jest.mock("../../src/app/modules/booking/pricing/routeLine", () => ({
  getDrivingRouteLine: jest.fn(async (points: [number, number][]) => points),
}));
jest.mock("../../src/app/modules/user/user.model", () => ({ User: {} }));
jest.mock("../../src/app/modules/booking/booking.model", () => ({ Booking: {} }));
jest.mock("../../src/config/stripe", () => ({}));
jest.mock("../../src/helpers/stripeCopay", () => ({}));
jest.mock("../../src/config/redis.config", () => ({ RedisClient: {} }));
jest.mock("../../src/redis/redis.service", () => ({ redisService: {} }));

import { getTripPrice } from "../../src/app/modules/booking/pricing/tripQuote";
import {
  defaultPriceMethodFromRules,
  zonePricingFromPricingRules,
} from "../../src/app/modules/serviceAndTariff/counties/counties.pricingRules.utils";

/** Same shape the setup form + parseCountyUpload produce. */
const buildCounty = (rules: IPricingRule[], opts: { mapMobility?: boolean } = {}) => {
  const first = rules[0];
  const priceMethod = defaultPriceMethodFromRules(rules);
  const c: any = {
    _id: COUNTY_ID,
    isActive: true,
    geofences: [{ name: "Home", isActive: true, geometry: { type: "Polygon", coordinates: [[[-77.8, 37.2], [-77.4, 37.2], [-77.4, 37.5], [-77.8, 37.5], [-77.8, 37.2]]] } }],
    mileageSource: "straight_line",
    mileageRounding: "none",
    mileagePrecision: 2,
    passengerCopayInside: 2,
    passengerCopayOutside: 5,
    pricingRules: rules,
    zonePricing: zonePricingFromPricingRules(rules),
    priceMethod,
    mobilityBillingMap:
      opts.mapMobility === false
        ? []
        : [{ mobilityId: MOBILITY, billingClass: "AMB", status: "enabled" }],
  };
  // Top-level fare = first rule (what parseCountyUpload / topLevelFromFirstRule do).
  if (priceMethod === "flat_rate") c.flat_rate_price = first.flatRate;
  if (priceMethod === "per_mile") {
    c.base_rate = first.baseRate;
    c.per_mile_rate = first.additionalMileRate;
  }
  if (priceMethod === "first_x_miles") {
    c.initial_miles = first.includedMiles;
    c.initial_charge = first.baseRate;
    c.additional_per_mile = first.additionalMileRate;
  }
  return c;
};

const quote = (
  pickup: [number, number],
  dropoff: [number, number],
  tripType: "one-way" | "round-trip" = "one-way",
) =>
  getTripPrice({
    pickup,
    dropoff,
    tripType,
    countyId: COUNTY_ID,
    mobilityRequirements: MOBILITY,
    serviceDate: "2026-11-24",
  });

const rule = (r: Partial<IPricingRule> & Pick<IPricingRule, "area" | "method">): IPricingRule => ({
  ruleName: `${r.area}-${r.method}`,
  billingClass: "AMB",
  ...r,
});

describe("pickup inside → dropoff outside", () => {
  it("flat rate: outside trip uses the OUTSIDE flat rate and copay", async () => {
    county = buildCounty([
      rule({ area: "inside", method: "flat_rate", flatRate: 30 }),
      rule({ area: "outside", method: "flat_rate", flatRate: 50 }),
    ]);
    const inside = await quote(HOME_A, HOME_B);
    const outside = await quote(HOME_A, AWAY);
    expect(inside.zone).toBe("inside");
    expect(inside.fundingSourceCharge).toBe(30);
    expect(inside.passengerCoPay).toBe(2);
    expect(outside.zone).toBe("outside");
    expect(outside.fundingSourceCharge).toBe(50);
    expect(outside.passengerCoPay).toBe(5);
  });

  it("flat rate round trip inside→outside: both legs outside (50 + 50, copay 5 + 5)", async () => {
    county = buildCounty([
      rule({ area: "inside", method: "flat_rate", flatRate: 30 }),
      rule({ area: "outside", method: "flat_rate", flatRate: 50 }),
    ]);
    const q = await quote(HOME_A, AWAY, "round-trip");
    expect(q.legs.map((l) => [l.zone, l.fundingSourceCharge, l.passengerCoPay])).toEqual([
      ["outside", 50, 5],
      ["outside", 50, 5],
    ]);
    expect(q.totalPrice).toBe(110);
  });

  it("per mile: outside uses outside base + rate", async () => {
    county = buildCounty([
      rule({ area: "inside", method: "per_mile", baseRate: 10, additionalMileRate: 1 }),
      rule({ area: "outside", method: "per_mile", baseRate: 20, additionalMileRate: 3 }),
    ]);
    const q = await quote(HOME_A, AWAY);
    const miles = q.legs[0].billingMileage;
    expect(q.zone).toBe("outside");
    expect(q.fundingSourceCharge).toBeCloseTo(20 + miles * 3, 2);
  });

  it("base + additional mileage: outside uses outside numbers", async () => {
    county = buildCounty([
      rule({
        area: "inside",
        method: "base_plus_additional_mileage",
        includedMiles: 5,
        baseRate: 25,
        additionalMileRate: 1,
      }),
      rule({
        area: "outside",
        method: "base_plus_additional_mileage",
        includedMiles: 5,
        baseRate: 40,
        additionalMileRate: 2.5,
      }),
    ]);
    const q = await quote(HOME_A, AWAY);
    const miles = q.legs[0].billingMileage;
    expect(q.fundingSourceCharge).toBeCloseTo(40 + Math.max(0, miles - 5) * 2.5, 2);
  });

  it("mileage brackets: outside uses the outside brackets", async () => {
    county = buildCounty([
      rule({
        area: "inside",
        method: "mileage_brackets",
        brackets: [{ from: 0, to: null, amount: 35 }],
      }),
      rule({
        area: "outside",
        method: "mileage_brackets",
        brackets: [{ from: 0, to: null, amount: 80 }],
      }),
    ]);
    const q = await quote(HOME_A, AWAY);
    expect(q.fundingSourceCharge).toBe(80);
  });

  it("mobility NOT mapped to a billing class: still outside rate", async () => {
    county = buildCounty(
      [
        rule({ area: "inside", method: "flat_rate", flatRate: 30 }),
        rule({ area: "outside", method: "flat_rate", flatRate: 50 }),
      ],
      { mapMobility: false },
    );
    const q = await quote(HOME_A, AWAY);
    expect(q.fundingSourceCharge).toBe(50);
  });

  it("outside rule listed FIRST: inside trip still gets the inside rate", async () => {
    county = buildCounty([
      rule({ area: "outside", method: "flat_rate", flatRate: 50 }),
      rule({ area: "inside", method: "flat_rate", flatRate: 30 }),
    ]);
    expect((await quote(HOME_A, HOME_B)).fundingSourceCharge).toBe(30);
    expect((await quote(HOME_A, AWAY)).fundingSourceCharge).toBe(50);
  });

  it("'both' rule + specific outside rule: outside rule wins regardless of order", async () => {
    const both = rule({ area: "both", method: "flat_rate", flatRate: 30 });
    const out = rule({ area: "outside", method: "flat_rate", flatRate: 50 });
    county = buildCounty([both, out]);
    expect((await quote(HOME_A, AWAY)).fundingSourceCharge).toBe(50);
    county = buildCounty([out, both]);
    expect((await quote(HOME_A, AWAY)).fundingSourceCharge).toBe(50);
    expect((await quote(HOME_A, HOME_B)).fundingSourceCharge).toBe(30);
  });

  it("only an INSIDE rule configured: an outside trip must not silently get the inside rate", async () => {
    county = buildCounty([rule({ area: "inside", method: "flat_rate", flatRate: 30 })]);
    await expect(quote(HOME_A, AWAY)).rejects.toThrow(/outside/i);
  });
});
