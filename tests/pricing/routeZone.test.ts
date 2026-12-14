// Inside / outside along the whole driving route (polyline), against the
// funding source's geofences. Also: advance-booking hours on same-day trips,
// read in the business time zone (America/New_York), not the server's.

type P = [number, number];

// At latitude ~37.5: 1 m ≈ 0.000009° of latitude.
const M_LAT = 1 / 111_000;

const polygon = (rings: P[][]) => ({
  name: "Fence",
  isActive: true,
  geometry: { type: "Polygon", coordinates: rings },
});

// A "C"-shaped service area: a box with a notch cut from the top middle.
// Left arm lng -77.8..-77.7, right arm -77.5..-77.4, joined at the bottom
// (lat 37.2..37.3). The notch (lng -77.7..-77.5, lat 37.3..37.6) is OUTSIDE.
const C_FENCE: P[] = [
  [-77.8, 37.2], [-77.4, 37.2], [-77.4, 37.6], [-77.5, 37.6], [-77.5, 37.3],
  [-77.7, 37.3], [-77.7, 37.6], [-77.8, 37.6], [-77.8, 37.2],
];
const BOX: P[] = [[-77.8, 37.2], [-77.4, 37.2], [-77.4, 37.6], [-77.8, 37.6], [-77.8, 37.2]];
const HOLE: P[] = [[-77.65, 37.35], [-77.55, 37.35], [-77.55, 37.45], [-77.65, 37.45], [-77.65, 37.35]];

const LEFT_ARM: P = [-77.75, 37.5];
const RIGHT_ARM: P = [-77.45, 37.5];

const route = jest.fn<Promise<P[] | null>, [P[]]>();
jest.mock("../../src/app/modules/booking/pricing/routeLine", () => ({
  ...jest.requireActual("../../src/app/modules/booking/pricing/routeLine"),
  getDrivingRouteLine: (points: P[]) => route(points),
}));

let county: any;
jest.mock("../../src/app/modules/serviceAndTariff/counties/counties.model", () => ({
  County: {
    findOne: jest.fn(() => ({
      sort: () => ({ lean: async () => county }),
      lean: async () => county,
    })),
  },
}));
jest.mock("../../src/app/modules/user/user.model", () => ({ User: {} }));
jest.mock("../../src/app/modules/booking/booking.model", () => ({ Booking: {} }));
jest.mock("../../src/config/stripe", () => ({}));
jest.mock("../../src/helpers/stripeCopay", () => ({}));
jest.mock("../../src/config/redis.config", () => ({ RedisClient: {} }));
jest.mock("../../src/redis/redis.service", () => ({ redisService: {} }));

import { resolveLegZone } from "../../src/app/modules/booking/pricing/tripZone";
import { decodePolyline } from "../../src/app/modules/booking/pricing/routeLine";
import { evaluateContractRules } from "../../src/app/modules/booking/booking.contractRules";
import { businessDateTimeToInstant } from "../../src/util/businessTime";

const COUNTY_ID = "64b7f0c2a1b2c3d4e5f60718";
const fenceCounty = (geofences: any[], extra: any = {}) => ({
  _id: COUNTY_ID,
  isActive: true,
  geofences,
  ...extra,
});

beforeEach(() => route.mockReset());

describe("inside / outside along the driving route", () => {
  it("pickup and dropoff inside, but the road crosses the notch → OUTSIDE", async () => {
    // Old point check said "inside" here: both ends are inside the fence.
    route.mockResolvedValue([LEFT_ARM, RIGHT_ARM]);
    const result = await resolveLegZone(fenceCounty([polygon([C_FENCE])]), [LEFT_ARM, RIGHT_ARM]);
    expect(result.zone).toBe("outside");
    expect(result.outsideMeters).toBeGreaterThan(17_000); // ~0.2° of lng across the notch
  });

  it("same trip, road goes around through the bottom → INSIDE", async () => {
    route.mockResolvedValue([LEFT_ARM, [-77.75, 37.25], [-77.45, 37.25], RIGHT_ARM]);
    const result = await resolveLegZone(fenceCounty([polygon([C_FENCE])]), [LEFT_ARM, RIGHT_ARM]);
    expect(result.zone).toBe("inside");
    expect(result.outsideMeters).toBe(0);
  });

  it("road along the border 10 m outside counts as inside (15 m tolerance)", async () => {
    const edge = 37.6 + 10 * M_LAT;
    route.mockResolvedValue([[-77.7, 37.59], [-77.7, edge], [-77.5, edge], [-77.5, 37.59]]);
    const result = await resolveLegZone(fenceCounty([polygon([BOX])]), [[-77.7, 37.59], [-77.5, 37.59]]);
    expect(result.zone).toBe("inside");
  });

  it("road 20 m outside the border is OUTSIDE", async () => {
    const edge = 37.6 + 20 * M_LAT;
    route.mockResolvedValue([[-77.7, 37.59], [-77.7, edge], [-77.5, edge], [-77.5, 37.59]]);
    const result = await resolveLegZone(fenceCounty([polygon([BOX])]), [[-77.7, 37.59], [-77.5, 37.59]]);
    expect(result.zone).toBe("outside");
  });

  it("a short spike 20 m out between two long inside stretches is still caught", async () => {
    const spike = 37.6 + 20 * M_LAT;
    route.mockResolvedValue([[-77.79, 37.59], [-77.6, 37.599], [-77.6, spike], [-77.6, 37.599], [-77.41, 37.59]]);
    const result = await resolveLegZone(fenceCounty([polygon([BOX])]), [[-77.79, 37.59], [-77.41, 37.59]]);
    expect(result.zone).toBe("outside");
  });

  it("road through a hole in the fence is OUTSIDE", async () => {
    route.mockResolvedValue([[-77.75, 37.4], [-77.45, 37.4]]);
    const result = await resolveLegZone(fenceCounty([polygon([BOX, HOLE])]), [[-77.75, 37.4], [-77.45, 37.4]]);
    expect(result.zone).toBe("outside");
  });

  it("two fences that touch: a road from one into the other stays INSIDE", async () => {
    const west: P[] = [[-77.8, 37.2], [-77.6, 37.2], [-77.6, 37.6], [-77.8, 37.6], [-77.8, 37.2]];
    const east: P[] = [[-77.6, 37.2], [-77.4, 37.2], [-77.4, 37.6], [-77.6, 37.6], [-77.6, 37.2]];
    route.mockResolvedValue([[-77.7, 37.4], [-77.5, 37.4]]);
    const result = await resolveLegZone(
      fenceCounty([polygon([west]), polygon([east])]),
      [[-77.7, 37.4], [-77.5, 37.4]],
    );
    expect(result.zone).toBe("inside");
  });

  it("an inactive fence does not count", async () => {
    route.mockResolvedValue([[-77.7, 37.4], [-77.5, 37.4]]);
    const result = await resolveLegZone(
      fenceCounty([{ ...polygon([BOX]), isActive: false }]),
      [[-77.7, 37.4], [-77.5, 37.4]],
    );
    expect(result.zone).toBe("outside");
  });

  it("a stop outside makes the leg OUTSIDE even if the road line misses it", async () => {
    const stop: P = [-77.3, 37.4];
    route.mockResolvedValue([[-77.7, 37.4], [-77.5, 37.4]]);
    const result = await resolveLegZone(fenceCounty([polygon([BOX])]), [[-77.7, 37.4], stop, [-77.5, 37.4]]);
    expect(result.zone).toBe("outside");
  });

  it("no route from Google → error, never a silent guess", async () => {
    route.mockResolvedValue(null);
    await expect(
      resolveLegZone(fenceCounty([polygon([BOX])]), [[-77.7, 37.4], [-77.5, 37.4]]),
    ).rejects.toThrow(/driving route/);
  });

  it("large real-size fence (140k points) and long route stay fast", async () => {
    const ring: P[] = [];
    const n = 140_000;
    for (let i = 0; i <= n; i += 1) {
      const a = (2 * Math.PI * i) / n;
      ring.push([-77.6 + 0.3 * Math.cos(a), 37.4 + 0.25 * Math.sin(a)]);
    }
    const road: P[] = [];
    // Starts inside the circle (lng -77.9..-77.3) and leaves it on the east side.
    for (let i = 0; i <= 5000; i += 1) road.push([-77.6 + (0.4 * i) / 5000, 37.4]);
    route.mockResolvedValue(road);
    const started = Date.now();
    const result = await resolveLegZone(fenceCounty([polygon([ring])]), [road[0], road[road.length - 1]]);
    expect(result.zone).toBe("outside");
    // Inside part of the same road stays inside.
    route.mockResolvedValue(road.slice(0, 2500));
    const inner = await resolveLegZone(fenceCounty([polygon([ring])]), [road[0], road[2499]]);
    expect(inner.zone).toBe("inside");
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("Google polyline decoding", () => {
  it("decodes Google's documented example", () => {
    expect(decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@")).toEqual([
      [-120.2, 38.5],
      [-120.95, 40.7],
      [-126.453, 43.252],
    ]);
  });
});

describe("advance booking hours on same-day trips", () => {
  it("reads pickup time as New York wall clock (winter and summer)", () => {
    expect(businessDateTimeToInstant("2026-12-09", 10 * 60, "America/New_York")).toBe(
      Date.UTC(2026, 11, 9, 15, 0),
    );
    expect(businessDateTimeToInstant("2026-07-01", 10 * 60, "America/New_York")).toBe(
      Date.UTC(2026, 6, 1, 14, 0),
    );
  });

  // serviceDate + "h:mm AM/PM" in New York for an instant `minutesAhead` from now.
  const nyPickup = (minutesAhead: number) => {
    const at = new Date(Date.now() + minutesAhead * 60_000);
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      })
        .formatToParts(at)
        .map((p) => [p.type, p.value]),
    );
    return {
      serviceDate: `${parts.year}-${parts.month}-${parts.day}`,
      pickupTime: `${parts.hour}:${parts.minute} ${parts.dayPeriod}`,
    };
  };

  const rulesCounty = () =>
    fenceCounty([polygon([BOX])], {
      eligibility: {},
      programRules: { advanceBookingHoursInside: 0.5, advanceBookingHoursOutside: 1 },
    });

  const run = (minutesAhead: number, dropoff: P) => {
    const { serviceDate, pickupTime } = nyPickup(minutesAhead);
    route.mockImplementation(async (points) => points);
    return evaluateContractRules({
      pickup: [-77.7, 37.4],
      dropoff,
      countyId: COUNTY_ID,
      serviceDate,
      pickupTime,
    });
  };

  it("inside trip 45 min from now passes the 30-minute rule", async () => {
    county = rulesCounty();
    const result = await run(45, [-77.5, 37.4]);
    expect(result.zone).toBe("inside");
    expect(result.violations).toEqual([]);
  });

  it("inside trip 15 min from now is blocked by the 30-minute rule", async () => {
    county = rulesCounty();
    const result = await run(15, [-77.5, 37.4]);
    expect(result.violations).toEqual([
      "Trips inside the service area must be booked at least 30 minutes before pickup.",
    ]);
  });

  it("outside trip 45 min from now is blocked by the 1-hour rule", async () => {
    county = rulesCounty();
    const result = await run(45, [-77.3, 37.4]);
    expect(result.zone).toBe("outside");
    expect(result.violations).toEqual([
      "Trips outside the service area must be booked at least 1 hour before pickup.",
    ]);
  });

  it("outside trip 90 min from now passes the 1-hour rule", async () => {
    county = rulesCounty();
    const result = await run(90, [-77.3, 37.4]);
    expect(result.violations).toEqual([]);
  });

  it("pickup already passed: one clear message (not the notice one)", async () => {
    county = rulesCounty();
    const result = await run(-30, [-77.5, 37.4]);
    expect(result.violations).toEqual([
      "This pickup time has already passed. Choose a later time or date.",
    ]);
  });

  it("pickup already passed is refused even with NO minimum notice set", async () => {
    county = fenceCounty([polygon([BOX])], { eligibility: {}, programRules: {} });
    const result = await run(-5, [-77.5, 37.4]);
    expect(result.violations).toEqual([
      "This pickup time has already passed. Choose a later time or date.",
    ]);
  });

  it("no minimum notice: a pickup a few minutes ahead is fine", async () => {
    county = fenceCounty([polygon([BOX])], { eligibility: {}, programRules: {} });
    const result = await run(10, [-77.5, 37.4]);
    expect(result.violations).toEqual([]);
  });
});
