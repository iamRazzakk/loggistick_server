// Trip reason inside/outside permissions — e.g. Chesterfield blocks "Personal"
// outside the service area. The zone comes from the funding source geofence.

const HOME_A: [number, number] = [-77.59, 37.42];
const HOME_B: [number, number] = [-77.6, 37.43];
const AWAY: [number, number] = [-77.0, 38.9];

const insideHome = ([lng, lat]: [number, number]) =>
  lng > -77.8 && lng < -77.4 && lat > 37.2 && lat < 37.6;

const pointFromFilter = (filter: any): [number, number] =>
  filter.$or[0].geofences.$elemMatch.geometry.$geoIntersects.$geometry.coordinates;

const COUNTY_ID = "64b7f0c2a1b2c3d4e5f60718";
const county = {
  _id: COUNTY_ID,
  name: "Chesterfield",
  isActive: true,
  geofences: [{ name: "Home", isActive: true, geometry: { type: "Polygon", coordinates: [[[-77.8, 37.2], [-77.4, 37.2], [-77.4, 37.6], [-77.8, 37.6], [-77.8, 37.2]]] } }],
  eligibility: {},
  programRules: {
    extraStopsAllowed: false,
    tripReasons: [
      { name: "Personal", inside: "allowed", outside: "blocked" },
      { name: "Medical Appointment", inside: "allowed", outside: "allowed" },
    ],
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

import {
  assertContractRulesBeforePrice,
  evaluateContractRules,
} from "../../src/app/modules/booking/booking.contractRules";

const check = (
  tripReason: string,
  pickup: [number, number],
  dropoff: [number, number],
  stop?: [number, number],
) => evaluateContractRules({ pickup, dropoff, stop, tripReason, countyId: COUNTY_ID });

describe("trip reason zone permissions", () => {
  it("blocks Personal when the trip goes outside", async () => {
    const r = await check("Personal", HOME_A, AWAY);
    expect(r.zone).toBe("outside");
    expect(r.violations).toEqual([
      'Personal trips are only available inside Chesterfield County. Choose a Medical Appointment trip, or keep the pickup and drop-off inside Chesterfield County.',
    ]);
  });

  it("blocks Personal for the reverse direction too (outside → home)", async () => {
    const r = await check("Personal", AWAY, HOME_A);
    expect(r.zone).toBe("outside");
    expect(r.violations).toHaveLength(1);
  });

  it("matches the reason name case-insensitively", async () => {
    const r = await check("personal", HOME_A, AWAY);
    expect(r.violations).toHaveLength(1);
  });

  it("allows Personal fully inside", async () => {
    const r = await check("Personal", HOME_A, HOME_B);
    expect(r.zone).toBe("inside");
    expect(r.violations).toEqual([]);
  });

  it("allows a reason that is permitted outside", async () => {
    const r = await check("Medical Appointment", HOME_A, AWAY);
    expect(r.violations).toEqual([]);
  });

  it("flags a reason not configured on the funding source", async () => {
    const r = await check("Dental", HOME_A, HOME_B);
    expect(r.violations[0]).toMatch(/not configured/);
  });

  it("flags stops when the funding source has them turned off", async () => {
    const r = await check("Personal", HOME_A, HOME_B, HOME_B);
    expect(r.violations).toContain("Additional stops are not permitted under this program.");
  });

  it("assert throws with the violation message (Show Price / create)", async () => {
    await expect(
      assertContractRulesBeforePrice({
        pickup: HOME_A,
        dropoff: AWAY,
        tripReason: "Personal",
        countyId: COUNTY_ID,
      }),
    ).rejects.toThrow('Personal trips are only available inside Chesterfield County. Choose a Medical Appointment trip, or keep the pickup and drop-off inside Chesterfield County.');
  });
});
