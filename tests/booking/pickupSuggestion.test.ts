// Appointment time vs pickup time vs minimum booking notice (client spec
// 2026-12-14). Pickup = appointment − driving time (traffic) − arrival
// buffer; booking must be made ≥ N hours before the PICKUP. Buffer and N
// come from the funding source's programRules.

type P = [number, number];

let zone: "inside" | "outside" = "inside";
jest.mock("../../src/app/modules/booking/pricing/tripZone", () => ({
  resolveLegZone: jest.fn(async () => ({ zone, outsideMeters: 0 })),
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
jest.mock("../../src/config", () => {
  const actual = jest.requireActual("../../src/config");
  return {
    __esModule: true,
    default: {
      ...actual.default,
      googleMapApi: { apiKey: "test-key" },
      businessTimeZone: "America/New_York",
    },
  };
});

import {
  fetchDrivingEstimate,
  latestBookingInstant,
  minutesToClock12,
  pickupMinutesFor,
  suggestPickupTime,
} from "../../src/app/modules/booking/booking.pickupSuggestion";
import { businessDateTimeToInstant } from "../../src/util/businessTime";

// Client's example: 7201 Stafford Park Dr, Moseley → 400 Southlake Blvd,
// North Chesterfield (~13 mi).
const MOSELEY: P = [-77.6625, 37.4243];
const SOUTHLAKE: P = [-77.5975, 37.5063];
const STOP: P = [-77.63, 37.47];
const COUNTY_ID = "64b7f0c2a1b2c3d4e5f60718";
const DAY = "2027-01-15";

const makeCounty = (programRules: any = {}) => ({
  _id: COUNTY_ID,
  isActive: true,
  geofences: [],
  programRules,
});

const minutesOf = (seconds: number) => ({
  durationSeconds: seconds,
  distanceMeters: 13 * 1609.344,
});

const input = (extra: any = {}) => ({
  pickup: MOSELEY,
  dropoff: SOUTHLAKE,
  serviceDate: DAY,
  appointmentTime: "2:00 PM",
  countyId: COUNTY_ID,
  ...extra,
});

// "Now" = the day before, so the notice is always met unless a test says so.
const NOW = Date.parse("2027-01-14T12:00:00Z");
let nowSpy: jest.SpyInstance;

beforeEach(() => {
  zone = "inside";
  county = makeCounty({ arrivalBufferMinutes: 5, advanceBookingHoursInside: 2 });
  nowSpy = jest.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => nowSpy.mockRestore());

describe("pure calculation", () => {
  it("client example: 2:00 PM − 25 min drive − 5 min buffer = 1:30 PM", () => {
    const pickup = pickupMinutesFor({ appointmentMinutes: 14 * 60, driveSeconds: 25 * 60, bufferMinutes: 5 });
    expect(minutesToClock12(pickup!)).toBe("1:30 PM");
  });

  it("partial minutes of driving round UP (never plan a late arrival)", () => {
    const pickup = pickupMinutesFor({ appointmentMinutes: 14 * 60, driveSeconds: 25 * 60 + 1, bufferMinutes: 5 });
    expect(minutesToClock12(pickup!)).toBe("1:29 PM");
  });

  it("pickup before midnight of the service day → null (manual entry)", () => {
    expect(pickupMinutesFor({ appointmentMinutes: 10, driveSeconds: 25 * 60, bufferMinutes: 5 })).toBeNull();
  });

  it("negative buffer is treated as 0", () => {
    expect(pickupMinutesFor({ appointmentMinutes: 600, driveSeconds: 600, bufferMinutes: -5 })).toBe(590);
  });

  it("client example: pickup 1:30 PM with 2 h notice → latest booking 11:30 AM", () => {
    const pickup = businessDateTimeToInstant(DAY, 13 * 60 + 30)!;
    const latest = businessDateTimeToInstant(DAY, 11 * 60 + 30)!;
    expect(latestBookingInstant(pickup, 2)).toBe(latest);
  });

  it("12-hour labels around noon and midnight", () => {
    expect(minutesToClock12(0)).toBe("12:00 AM");
    expect(minutesToClock12(12 * 60)).toBe("12:00 PM");
    expect(minutesToClock12(23 * 60 + 59)).toBe("11:59 PM");
  });
});

describe("suggestPickupTime", () => {
  it("QA 2026-12-19: the picked route's minutes are used as-is (42 min → 9:13 AM)", async () => {
    const estimate = jest.fn(async () => minutesOf(40 * 60));
    const result = await suggestPickupTime(
      input({ appointmentTime: "10:00 AM", routeDurationMinutes: 42 }),
      estimate,
    );
    expect(estimate).not.toHaveBeenCalled();
    expect(result.driveMinutes).toBe(42);
    expect(result.pickupTime).toBe("9:13 AM");
    expect(result.durationSource).toBe("selected_route");
  });

  it("without a picked route the traffic estimate is used and labelled", async () => {
    const result = await suggestPickupTime(input(), async () => minutesOf(25 * 60));
    expect(result.durationSource).toBe("estimate");
  });

  it("client example end to end: 1:30 PM pickup, latest booking 11:30 AM", async () => {
    const estimate = jest.fn(async () => minutesOf(25 * 60));
    const result = await suggestPickupTime(input(), estimate);
    expect(result.pickupTime).toBe("1:30 PM");
    expect(result.pickupTime24).toBe("13:30");
    expect(result.driveMinutes).toBe(25);
    expect(result.arrivalBufferMinutes).toBe(5);
    expect(result.minimumNoticeHours).toBe(2);
    expect(result.distanceMiles).toBe(13);
    expect(result.latestBookingAt).toBe(
      new Date(businessDateTimeToInstant(DAY, 11 * 60 + 30)!).toISOString(),
    );
    expect(result.latestBookingLabel).toBe("Jan 15, 11:30 AM");
    expect(result.meetsMinimumNotice).toBe(true);
  });

  it("buffer is read from the funding source (15 min)", async () => {
    county = makeCounty({ arrivalBufferMinutes: 15 });
    const result = await suggestPickupTime(input(), async () => minutesOf(25 * 60));
    expect(result.pickupTime).toBe("1:20 PM");
  });

  it("buffer 0 is honoured (not replaced by the default)", async () => {
    county = makeCounty({ arrivalBufferMinutes: 0 });
    const result = await suggestPickupTime(input(), async () => minutesOf(25 * 60));
    expect(result.pickupTime).toBe("1:35 PM");
  });

  it("older funding source without a buffer → default 5 min", async () => {
    county = makeCounty({});
    const result = await suggestPickupTime(input(), async () => minutesOf(25 * 60));
    expect(result.arrivalBufferMinutes).toBe(5);
    expect(result.pickupTime).toBe("1:30 PM");
    expect(result.minimumNoticeHours).toBe(0);
  });

  it("outside trip uses the OUTSIDE notice hours", async () => {
    zone = "outside";
    county = makeCounty({ advanceBookingHoursInside: 2, advanceBookingHoursOutside: 24 });
    const result = await suggestPickupTime(input(), async () => minutesOf(25 * 60));
    expect(result.zone).toBe("outside");
    expect(result.minimumNoticeHours).toBe(24);
    expect(result.latestBookingLabel).toBe("Jan 14, 1:30 PM");
  });

  it("notice already passed → meetsMinimumNotice false", async () => {
    // 12:00 PM on the service day; latest booking was 11:30 AM.
    nowSpy.mockReturnValue(businessDateTimeToInstant(DAY, 12 * 60)!);
    const result = await suggestPickupTime(input(), async () => minutesOf(25 * 60));
    expect(result.meetsMinimumNotice).toBe(false);
  });

  it("pickup time already over → pickupInPast true (and notice missed)", async () => {
    // Pickup is 1:30 PM; it is now 1:31 PM.
    nowSpy.mockReturnValue(businessDateTimeToInstant(DAY, 13 * 60 + 31)!);
    const result = await suggestPickupTime(input(), async () => minutesOf(25 * 60));
    expect(result.pickupTime).toBe("1:30 PM");
    expect(result.pickupInPast).toBe(true);
    expect(result.meetsMinimumNotice).toBe(false);
  });

  it("notice missed but pickup still ahead → pickupInPast false", async () => {
    nowSpy.mockReturnValue(businessDateTimeToInstant(DAY, 12 * 60)!);
    const result = await suggestPickupTime(input(), async () => minutesOf(25 * 60));
    expect(result.pickupInPast).toBe(false);
    expect(result.meetsMinimumNotice).toBe(false);
  });

  it("notice exactly at the latest moment is still allowed", async () => {
    nowSpy.mockReturnValue(businessDateTimeToInstant(DAY, 11 * 60 + 30)!);
    const result = await suggestPickupTime(input(), async () => minutesOf(25 * 60));
    expect(result.meetsMinimumNotice).toBe(true);
  });

  it("second pass re-estimates for the actual departure (rush-hour traffic)", async () => {
    const departures: (number | null)[] = [];
    // Leaving 1:25 PM (first guess) → 20 min; leaving 1:35 PM → 28 min.
    const estimate = jest.fn(async (_p: P[], departure: number | null) => {
      departures.push(departure);
      return minutesOf(departures.length === 1 ? 20 * 60 : 28 * 60);
    });
    const result = await suggestPickupTime(input(), estimate);
    expect(estimate).toHaveBeenCalledTimes(2);
    expect(departures[0]).toBe(businessDateTimeToInstant(DAY, 13 * 60 + 25));
    expect(departures[1]).toBe(businessDateTimeToInstant(DAY, 13 * 60 + 35));
    expect(result.pickupTime).toBe("1:27 PM");
  });

  it("only one Routes call when the first guess was already right", async () => {
    const estimate = jest.fn(async () => minutesOf(30 * 60));
    await suggestPickupTime(input(), estimate);
    expect(estimate).toHaveBeenCalledTimes(1);
  });

  it("second Routes call fails → keeps the first estimate", async () => {
    const estimate = jest
      .fn()
      .mockResolvedValueOnce(minutesOf(20 * 60))
      .mockResolvedValueOnce(null);
    const result = await suggestPickupTime(input(), estimate);
    expect(result.pickupTime).toBe("1:35 PM");
  });

  it("Routes API unavailable → 502 asking for manual pickup", async () => {
    await expect(suggestPickupTime(input(), async () => null)).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringMatching(/enter the pickup time manually/),
    });
  });

  it("stop is passed through as an intermediate point", async () => {
    const estimate = jest.fn(async (_p: P[], _d: number | null) => minutesOf(30 * 60));
    await suggestPickupTime(input({ stop: STOP }), estimate);
    expect(estimate.mock.calls[0][0]).toEqual([MOSELEY, STOP, SOUTHLAKE]);
  });

  it("24-hour appointment input works the same", async () => {
    const result = await suggestPickupTime(input({ appointmentTime: "14:00" }), async () => minutesOf(25 * 60));
    expect(result.pickupTime).toBe("1:30 PM");
  });

  it("early-morning appointment that would need a pickup before midnight → 400", async () => {
    await expect(
      suggestPickupTime(input({ appointmentTime: "12:15 AM" }), async () => minutesOf(25 * 60)),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("bad appointment time → 400", async () => {
    await expect(
      suggestPickupTime(input({ appointmentTime: "25:00" }), async () => minutesOf(60)),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("bad service date → 400", async () => {
    await expect(
      suggestPickupTime(input({ serviceDate: "15/01/2027" }), async () => minutesOf(60)),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("daylight-saving day: latest booking is exactly 2 real hours before pickup", async () => {
    // 2027-03-14: clocks jump 2:00 → 3:00 AM in Virginia.
    const day = "2027-03-14";
    nowSpy.mockReturnValue(Date.parse("2027-03-13T12:00:00Z"));
    const result = await suggestPickupTime(
      input({ serviceDate: day, appointmentTime: "4:30 AM" }),
      async () => minutesOf(25 * 60),
    );
    expect(result.pickupTime).toBe("4:00 AM");
    const pickupAt = businessDateTimeToInstant(day, 4 * 60)!;
    expect(Date.parse(result.latestBookingAt!)).toBe(pickupAt - 2 * 3_600_000);
    expect(result.latestBookingLabel).toBe("Mar 14, 1:00 AM");
  });
});

describe("fetchDrivingEstimate (Routes API request)", () => {
  const realFetch = global.fetch;
  let sent: any;
  beforeEach(() => {
    sent = null;
    global.fetch = jest.fn(async (_url: any, init: any) => {
      sent = { headers: init.headers, body: JSON.parse(init.body) };
      return { json: async () => ({ routes: [{ duration: "1500s", distanceMeters: 20921 }] }) } as any;
    }) as any;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  it("asks for traffic-aware duration at the future departure time", async () => {
    const departure = NOW + 3 * 3_600_000;
    const result = await fetchDrivingEstimate([MOSELEY, SOUTHLAKE], departure);
    expect(result).toEqual({ durationSeconds: 1500, distanceMeters: 20921 });
    expect(sent.body.routingPreference).toBe("TRAFFIC_AWARE");
    expect(sent.body.departureTime).toBe(new Date(departure).toISOString());
    expect(sent.headers["X-Goog-FieldMask"]).toContain("routes.duration");
  });

  it("past departure is left out (Google rejects past times)", async () => {
    await fetchDrivingEstimate([MOSELEY, SOUTHLAKE], NOW - 60_000);
    expect(sent.body.departureTime).toBeUndefined();
  });

  it("stop goes in intermediates", async () => {
    await fetchDrivingEstimate([MOSELEY, STOP, SOUTHLAKE], null);
    expect(sent.body.intermediates).toHaveLength(1);
    expect(sent.body.intermediates[0].location.latLng).toEqual({ latitude: STOP[1], longitude: STOP[0] });
  });

  it("no route in the answer → null", async () => {
    global.fetch = jest.fn(async () => ({ json: async () => ({}) })) as any;
    expect(await fetchDrivingEstimate([MOSELEY, SOUTHLAKE], null)).toBeNull();
  });

  it("network error → null", async () => {
    global.fetch = jest.fn(async () => {
      throw new Error("offline");
    }) as any;
    expect(await fetchDrivingEstimate([MOSELEY, SOUTHLAKE], null)).toBeNull();
  });
});
