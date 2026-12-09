// Round-trip zone pricing: a funding source is defined around its home area
// ("inside"). Any trip that leaves that area is "outside" — including the
// return leg back home. Mirrors the Dhaka → Chattogram → Dhaka example.

// Home service area: a box around "Dhaka". Everything else is outside.
const DHAKA_A: [number, number] = [90.4, 23.8];
const DHAKA_B: [number, number] = [90.42, 23.75];
const CHATTOGRAM: [number, number] = [91.8, 22.35];

const insideHome = ([lng, lat]: [number, number]) =>
  lng > 90.2 && lng < 90.6 && lat > 23.6 && lat < 24.0;

const pointFromFilter = (filter: any): [number, number] =>
  filter.$or[0].geofences.$elemMatch.geometry.$geoIntersects.$geometry.coordinates;

const COUNTY_ID = "64b7f0c2a1b2c3d4e5f60718";
const county = {
  _id: COUNTY_ID,
  isActive: true,
  geofences: [{ name: "Home", isActive: true, geometry: { type: "Polygon", coordinates: [[[90.2, 23.6], [90.6, 23.6], [90.6, 24.0], [90.2, 24.0], [90.2, 23.6]]] } }],
  priceMethod: "per_mile",
  mileageSource: "straight_line",
  mileageRounding: "none",
  mileagePrecision: 2,
  passengerCopayInside: 2,
  passengerCopayOutside: 5,
  zonePricing: {
    inside: { priceMethod: "per_mile", base_rate: 10, per_mile_rate: 1 },
    outside: { priceMethod: "per_mile", base_rate: 20, per_mile_rate: 3 },
  },
};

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
import { classifyZone } from "../../src/app/modules/booking/pricing/tripPricing";

const quote = (
  pickup: [number, number],
  dropoff: [number, number],
  tripType: "one-way" | "round-trip",
  stop?: [number, number],
) =>
  getTripPrice({ pickup, dropoff, stop, tripType, countyId: COUNTY_ID, serviceDate: "2026-11-24" });

describe("classifyZone", () => {
  it("is inside only when both ends are inside", () => {
    expect(classifyZone(true, true)).toBe("inside");
    expect(classifyZone(true, false)).toBe("outside");
    expect(classifyZone(false, true)).toBe("outside");
    expect(classifyZone(false, false)).toBe("outside");
  });
});

describe("getTripPrice zones", () => {
  it("Dhaka → Chattogram round trip: both legs are outside", async () => {
    const q = await quote(DHAKA_A, CHATTOGRAM, "round-trip");
    expect(q.legs.map((l) => [l.leg, l.zone])).toEqual([
      ["outbound", "outside"],
      ["return", "outside"],
    ]);
    // Outside card for each leg: 20 + miles * 3, copay 5 per leg.
    for (const leg of q.legs) {
      expect(leg.fundingSourceCharge).toBeCloseTo(20 + leg.billingMileage * 3, 2);
      expect(leg.passengerCoPay).toBe(5);
    }
    expect(q.passengerCoPay).toBe(10);
    expect(q.fundingSourceCharge).toBeCloseTo(
      q.legs[0].fundingSourceCharge + q.legs[1].fundingSourceCharge,
      2,
    );
    expect(q.totalPrice).toBeCloseTo(q.fundingSourceCharge + q.passengerCoPay, 2);
  });

  it("Chattogram → Dhaka (pickup outside) is outside both ways", async () => {
    const q = await quote(CHATTOGRAM, DHAKA_A, "round-trip");
    expect(q.legs.every((l) => l.zone === "outside")).toBe(true);
  });

  it("Dhaka → Dhaka round trip stays inside on both legs", async () => {
    const q = await quote(DHAKA_A, DHAKA_B, "round-trip");
    expect(q.legs.map((l) => l.zone)).toEqual(["inside", "inside"]);
    for (const leg of q.legs) {
      expect(leg.fundingSourceCharge).toBeCloseTo(10 + leg.billingMileage * 1, 2);
      expect(leg.passengerCoPay).toBe(2);
    }
  });

  it("one-way Dhaka → Chattogram is a single outside leg", async () => {
    const q = await quote(DHAKA_A, CHATTOGRAM, "one-way");
    expect(q.legs).toHaveLength(1);
    expect(q.zone).toBe("outside");
  });

  it("a stop outside the area makes the outbound leg outside", async () => {
    const q = await quote(DHAKA_A, DHAKA_B, "round-trip", CHATTOGRAM);
    expect(q.legs[0].zone).toBe("outside");
    // Return leg is dropoff → pickup only (no stop), both inside.
    expect(q.legs[1].zone).toBe("inside");
  });
});

describe("copay source of truth", () => {
  const original = { ...county.zonePricing };
  afterEach(() => {
    county.zonePricing = { ...original } as any;
  });

  it("configured Outside copay wins over a stale zonePricing.passenger_copay", async () => {
    // Old data: both zone cards still carry the inside copay (2).
    county.zonePricing = {
      inside: { ...original.inside, passenger_copay: 2 },
      outside: { ...original.outside, passenger_copay: 2 },
    } as any;
    const q = await quote(DHAKA_A, CHATTOGRAM, "round-trip");
    expect(q.legs.map((l) => l.passengerCoPay)).toEqual([5, 5]);
    expect(q.passengerCoPay).toBe(10);
  });

  it("falls back to the zone card copay when no top-level copay is set", async () => {
    const saved = county.passengerCopayOutside;
    (county as any).passengerCopayOutside = undefined;
    county.zonePricing = {
      ...original,
      outside: { ...original.outside, passenger_copay: 7 },
    } as any;
    try {
      const q = await quote(DHAKA_A, CHATTOGRAM, "one-way");
      expect(q.passengerCoPay).toBe(7);
    } finally {
      county.passengerCopayOutside = saved;
    }
  });
});
