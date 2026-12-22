// Client 2026-12-14: Chesterfield funding source policy, reason × zone.
//   Medical, Work/Employment: inside + outside allowed.
//   Personal, Shopping, Community/Recreation: inside allowed, outside blocked.
// Message (QA 2026-12-22): "Personal trips are only available inside
// Chesterfield County. Choose a Medical or Work / Employment trip, or keep the
// pickup and drop-off inside Chesterfield County."

type P = [number, number];
const HOME_A: P = [-77.59, 37.42];
const HOME_B: P = [-77.6, 37.43];
const AWAY: P = [-77.0, 38.9];

const insideHome = ([lng, lat]: P) => lng > -77.8 && lng < -77.4 && lat > 37.2 && lat < 37.6;
const pointFromFilter = (filter: any): P =>
  filter.$or[0].geofences.$elemMatch.geometry.$geoIntersects.$geometry.coordinates;

const COUNTY_ID = "64b7f0c2a1b2c3d4e5f60718";
const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const BOOKING = "64b7f0c2a1b2c3d4e5f6b001";

const policy = [
  { name: "Medical", inside: "allowed", outside: "allowed" },
  { name: "Work / Employment", inside: "allowed", outside: "allowed" },
  { name: "Personal", inside: "allowed", outside: "blocked" },
  { name: "Shopping", inside: "allowed", outside: "blocked" },
  { name: "Community / Recreation", inside: "allowed", outside: "blocked" },
];

let county: any;
const makeCounty = (programRules: any = {}, extra: any = {}) => ({
  _id: COUNTY_ID,
  name: "Chesterfield County",
  isActive: true,
  geofences: [
    {
      name: "Home",
      isActive: true,
      geometry: {
        type: "Polygon",
        coordinates: [[[-77.8, 37.2], [-77.4, 37.2], [-77.4, 37.6], [-77.8, 37.6], [-77.8, 37.2]]],
      },
    },
  ],
  eligibility: {},
  programRules: { tripReasons: policy, ...programRules },
  ...extra,
});

const countyFindOne = jest.fn((_f: any) => ({
  sort: () => ({ lean: async () => county }),
  lean: async () => county,
}));
jest.mock("../../src/app/modules/serviceAndTariff/counties/counties.model", () => ({
  County: {
    findOne: (f: any) => countyFindOne(f),
    exists: jest.fn(async (filter: any) => (insideHome(pointFromFilter(filter)) ? { _id: COUNTY_ID } : null)),
  },
}));
jest.mock("../../src/app/modules/booking/pricing/routeLine", () => ({
  getDrivingRouteLine: jest.fn(async (points: P[]) => points),
}));
const riderDoc = { authorizationID: "A1", county: COUNTY_ID };
jest.mock("../../src/app/modules/user/user.model", () => ({
  User: { findById: () => ({ select: () => ({ lean: async () => riderDoc }) }) },
}));
const countDocuments = jest.fn(async (_f: any) => 0);
jest.mock("../../src/app/modules/booking/booking.model", () => ({
  Booking: { countDocuments: (f: any) => countDocuments(f) },
}));

import {
  assertContractRulesBeforePrice,
  evaluateContractRules,
  tripReasonBlockedMessage,
} from "../../src/app/modules/booking/booking.contractRules";

const check = (tripReason: string, dropoff: P, extra: any = {}) =>
  evaluateContractRules({ pickup: HOME_A, dropoff, tripReason, countyId: COUNTY_ID, ...extra });

beforeEach(() => {
  county = makeCounty();
  countDocuments.mockReset();
  countDocuments.mockResolvedValue(0);
  countyFindOne.mockClear();
});

describe("Chesterfield policy table (client spec)", () => {
  const table: [string, boolean, boolean][] = [
    ["Medical", true, true],
    ["Work / Employment", true, true],
    ["Personal", true, false],
    ["Shopping", true, false],
    ["Community / Recreation", true, false],
  ];

  it.each(table)("%s: inside allowed=%s", async (reason, insideOk) => {
    const r = await check(reason, HOME_B);
    expect(r.zone).toBe("inside");
    expect(r.violations.length === 0).toBe(insideOk);
  });

  it.each(table)("%s: outside allowed=%s (allowed %s inside)", async (reason, _inside, outsideOk) => {
    const r = await check(reason, AWAY);
    expect(r.zone).toBe("outside");
    if (outsideOk) {
      expect(r.violations).toEqual([]);
    } else {
      expect(r.violations).toEqual([
        `${reason} trips are only available inside Chesterfield County. Choose a Medical or Work / Employment trip, or keep the pickup and drop-off inside Chesterfield County.`,
      ]);
    }
  });

  it("plain sentence for Personal outside names the county and what to do (QA 2026-12-22)", async () => {
    const r = await check("Personal", AWAY);
    expect(r.violations[0]).toBe(
      "Personal trips are only available inside Chesterfield County. Choose a Medical or Work / Employment trip, or keep the pickup and drop-off inside Chesterfield County.",
    );
  });

  it("outside via a stop: pickup and dropoff inside but the stop is outside → blocked", async () => {
    const r = await evaluateContractRules({
      pickup: HOME_A,
      stop: AWAY,
      dropoff: HOME_B,
      tripReason: "Shopping",
      countyId: COUNTY_ID,
    });
    expect(r.zone).toBe("outside");
    expect(r.violations).toHaveLength(1);
  });

  it("reverse direction (outside → inside) is outside too", async () => {
    const r = await evaluateContractRules({ pickup: AWAY, dropoff: HOME_A, tripReason: "Personal", countyId: COUNTY_ID });
    expect(r.violations).toHaveLength(1);
  });

  it("reason typed with other case / spaces still matches the policy", async () => {
    const r = await check("  personal  ", AWAY);
    expect(r.violations[0]).toMatch(/^Personal trips are only available inside/);
  });

  it("assert (Show Price / create) throws 400 with the client message", async () => {
    await expect(
      assertContractRulesBeforePrice({ pickup: HOME_A, dropoff: AWAY, tripReason: "Personal", countyId: COUNTY_ID }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/^Personal trips are only available inside Chesterfield County/),
    });
  });

  it("admin override without the funding source allowing it → still blocked", async () => {
    await expect(
      assertContractRulesBeforePrice({
        pickup: HOME_A,
        dropoff: AWAY,
        tripReason: "Personal",
        countyId: COUNTY_ID,
        adminOverride: true,
        adminOverrideReason: "x",
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/override is not enabled/) });
  });

  it("admin override allowed by the funding source + reason → passes, marked overridden", async () => {
    county = makeCounty({}, { eligibility: { allowAdminOverride: true } });
    const r = await assertContractRulesBeforePrice({
      pickup: HOME_A,
      dropoff: AWAY,
      tripReason: "Personal",
      countyId: COUNTY_ID,
      adminOverride: true,
      adminOverrideReason: "county approved",
    });
    expect(r.overridden).toBe(true);
  });
});

describe("configurable per funding source", () => {
  it("another funding source may allow Personal outside", async () => {
    county = makeCounty({ tripReasons: [{ name: "Personal", inside: "allowed", outside: "allowed" }] });
    const r = await check("Personal", AWAY);
    expect(r.violations).toEqual([]);
  });

  it("a reason can be blocked INSIDE too (inside wording)", async () => {
    county = makeCounty({ tripReasons: [{ name: "Shopping", inside: "blocked", outside: "blocked" }] });
    const r = await check("Shopping", HOME_B);
    expect(r.violations).toEqual([
      "Shopping trips are not available inside Chesterfield County. Choose another trip reason.",
    ]);
  });

  it("message falls back to 'the service area' when the funding source has no name", () => {
    expect(tripReasonBlockedMessage("Personal", "outside", "  ")).toBe(
      "Personal trips are only available inside the service area. Choose another trip reason, or keep the pickup and drop-off inside the service area.",
    );
  });

  it("reason missing from the funding source list is flagged, not silently allowed", async () => {
    const r = await check("Dental", AWAY);
    expect(r.violations[0]).toMatch(/not configured/);
  });

  it("missing outside value (old record) counts as allowed — matches the setup UI", async () => {
    county = makeCounty({ tripReasons: [{ name: "Personal", inside: "allowed" }] });
    const r = await check("Personal", AWAY);
    expect(r.violations).toEqual([]);
  });
});

describe("trip limits on edits leave the booking itself out", () => {
  it("daily limit: excludeBookingId adds _id $ne to the count", async () => {
    county = makeCounty({}, { eligibility: { dailyTripLimit: 1 } });
    countDocuments.mockResolvedValue(0);
    await check("Medical", HOME_B, { userId: RIDER, serviceDate: "2099-01-01", excludeBookingId: BOOKING });
    const filter = countDocuments.mock.calls[0][0];
    expect(String(filter._id.$ne)).toBe(BOOKING);
  });

  it("without excludeBookingId (new booking) no _id filter", async () => {
    county = makeCounty({}, { eligibility: { dailyTripLimit: 1, monthlyTripLimit: 5 } });
    await check("Medical", HOME_B, { userId: RIDER, serviceDate: "2099-01-01" });
    for (const [filter] of countDocuments.mock.calls) expect(filter._id).toBeUndefined();
  });

  it("monthly limit also excludes it", async () => {
    county = makeCounty({}, { eligibility: { monthlyTripLimit: 3 } });
    await check("Medical", HOME_B, { userId: RIDER, serviceDate: "2099-01-01", excludeBookingId: BOOKING });
    expect(String(countDocuments.mock.calls[0][0]._id.$ne)).toBe(BOOKING);
  });

  it("cancelled and staff-rejected trips don't use up a limit", async () => {
    county = makeCounty({}, { eligibility: { dailyTripLimit: 1, monthlyTripLimit: 5 } });
    await check("Medical", HOME_B, { userId: RIDER, serviceDate: "2099-01-01" });
    expect(countDocuments.mock.calls.length).toBe(2);
    for (const [filter] of countDocuments.mock.calls) {
      expect(filter.bookingStatus).toEqual({ $ne: "cancelled" });
      expect(filter.isApproved).toEqual({ $ne: "rejected" });
    }
  });

  it("an invalid booking id is ignored rather than crashing", async () => {
    county = makeCounty({}, { eligibility: { dailyTripLimit: 1 } });
    await check("Medical", HOME_B, { userId: RIDER, serviceDate: "2099-01-01", excludeBookingId: "nope" });
    expect(countDocuments.mock.calls[0][0]._id).toBeUndefined();
  });
});

describe("county lookup by pickup point uses the same effective-date filter as pricing", () => {
  it("geo lookup includes effectiveFrom / effectiveTo for the service day", async () => {
    await evaluateContractRules({ pickup: HOME_A, dropoff: HOME_B, tripReason: "Medical", serviceDate: "2099-01-01" });
    const filter = countyFindOne.mock.calls[0][0];
    expect(JSON.stringify(filter.$and)).toContain('"$lte":"2099-01-01"');
    expect(JSON.stringify(filter.$and)).toContain('"$gte":"2099-01-01"');
  });
});

describe("QA-03: trip reason must be given when the Funding Source has reasons", () => {
  it("price / create without a reason → 400, no price (even inside)", async () => {
    for (const tripReason of [undefined, "", "   "]) {
      await expect(
        assertContractRulesBeforePrice({ pickup: HOME_A, dropoff: HOME_B, tripReason, countyId: COUNTY_ID } as any),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/^Trip reason is required for Chesterfield County\./),
      });
    }
  });

  it("missing reason + outside dropoff: still refused (was: reason check skipped)", async () => {
    await expect(
      assertContractRulesBeforePrice({ pickup: HOME_A, dropoff: AWAY, countyId: COUNTY_ID }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("live check (booking form, before a reason is picked) does not flag it", async () => {
    const r = await evaluateContractRules({ pickup: HOME_A, dropoff: HOME_B, countyId: COUNTY_ID });
    expect(r.violations).toEqual([]);
  });

  it("a Funding Source with no trip reasons configured does not require one", async () => {
    county = makeCounty({ tripReasons: undefined });
    await expect(
      assertContractRulesBeforePrice({ pickup: HOME_A, dropoff: HOME_B, countyId: COUNTY_ID }),
    ).resolves.toMatchObject({ violations: [], overridden: false });
  });
});

describe("item 1 / QA-04: minimum notice uses the Funding Source's own time zone", () => {
  // Pickup 10:00 on a fixed day; "now" 1 h before 10:00 New York = 7:00 Los Angeles.
  const DAY = "2099-06-01";
  const nyTen = Date.UTC(2099, 5, 1, 14, 0); // 10:00 EDT
  afterEach(() => jest.useRealTimers());

  it("2 h notice: 10:00 New York is 1 h away → blocked; 10:00 Los Angeles is 4 h away → ok", async () => {
    jest.useFakeTimers({ now: nyTen - 3_600_000, doNotFake: ["nextTick", "setImmediate"] });
    county = makeCounty({ advanceBookingHoursInside: 2 }, { timezone: "America/New_York" });
    let r = await evaluateContractRules({
      pickup: HOME_A, dropoff: HOME_B, tripReason: "Medical", countyId: COUNTY_ID, serviceDate: DAY, pickupTime: "10:00",
    });
    expect(r.violations.join(" ")).toMatch(/at least 2 hours before pickup/);

    county = makeCounty({ advanceBookingHoursInside: 2 }, { timezone: "America/Los_Angeles" });
    r = await evaluateContractRules({
      pickup: HOME_A, dropoff: HOME_B, tripReason: "Medical", countyId: COUNTY_ID, serviceDate: DAY, pickupTime: "10:00",
    });
    expect(r.violations).toEqual([]);
  });
});
