// QA 23 Dec 2026: Auto-Assign ranking (D36-44) and GPS miles (billing).
jest.mock("../src/config/redis.config", () => ({ RedisClient: {} }));
jest.mock("../src/redis/redis.service", () => ({ redisService: {} }));
import { rateDriver, toRankTrip } from "../src/app/modules/booking/booking.driverRank";
import { measureTrack } from "../src/app/modules/drivertracking/drivertracking.mileage";

const at = (mi: number) => [-77.5 + mi / 54.9, 37.4]; // about `mi` miles east
const trip = (start: number | null, from: number, to: number) =>
  toRankTrip({ pickupLocation: at(from), dropOffLocation: at(to) }, start);
const depot = (mi: number) => ({ point: at(mi) as [number, number], label: "the depot" });
const ok = (r: ReturnType<typeof rateDriver>) => {
  if (!r.ok) throw new Error(`refused: ${r.why}`);
  return r;
};

describe("rateDriver", () => {
  const t = trip(600, 10, 15);
  it("prefers the driver whose previous drop-off is near the pickup", () => {
    const near = ok(rateDriver(t, { trips: [trip(480, 5, 10)], base: depot(0) }));
    const far = ok(rateDriver(t, { trips: [], base: depot(40) }));
    expect(near.score).toBeLessThan(far.score);
    expect(near.reason).toBe("about 0.0 mi to the pickup from the previous drop-off, 1 other trip that day");
    expect(far.reason).toMatch(/from the depot, no other trips/);
  });
  it("59 minutes apart overlaps, 60 does not", () => {
    expect(rateDriver(t, { trips: [trip(659, 15, 16)] })).toEqual({ ok: false, why: "overlap" });
    expect(rateDriver(t, { trips: [trip(660, 15, 16)] }).ok).toBe(true);
  });
  it("refuses a pickup that can't be reached in time, before or after", () => {
    expect(rateDriver(t, { trips: [trip(530, 90, 100)] })).toEqual({ ok: false, why: "too_far" });
    expect(rateDriver(t, { trips: [trip(670, 100, 101)] })).toEqual({ ok: false, why: "too_far" });
  });
  it("equal distance: the lighter day wins", () => {
    const busy = ok(rateDriver(t, { trips: [trip(300, 0, 10), trip(400, 10, 10)] }));
    const light = ok(rateDriver(t, { trips: [trip(400, 10, 10)] }));
    expect(light.score).toBeLessThan(busy.score);
  });
  it("unknown places never invent miles", () => {
    const r = ok(rateDriver(toRankTrip({ pickupLocation: [0, 0] }, 600), { trips: [], base: depot(0) }));
    expect(r.emptyMiles).toBeNull();
    expect(r.reason).toBe("no other trips that day");
  });
});

describe("measureTrack", () => {
  const MIN = 60_000;
  const p = (min: number, mi: number) => ({ t: min * MIN, lng: at(mi)[0], lat: 37.4, spd: 30 });
  it("adds up the driven miles, only between pickup and drop-off", () => {
    const points = Array.from({ length: 31 }, (_, i) => p(i, i / 2));
    const r = measureTrack(points, 10 * MIN, 20 * MIN);
    expect(r.miles).toBeGreaterThan(4.5);
    expect(r.miles).toBeLessThan(6.5);
  });
  it("a hole or no points gives no miles, only the reason", () => {
    const hole = [p(0, 0), p(1, 0.5), p(12, 6), p(13, 6.5)];
    expect(measureTrack(hole, 0, 13 * MIN)).toEqual({ miles: null, note: "GPS track has a 11 min gap" });
    expect(measureTrack([], 0, 13 * MIN)).toEqual({ miles: null, note: "No GPS track for this trip" });
    expect(measureTrack([p(0, 0), p(1, 0.5)], 0, 30 * MIN).miles).toBeNull();
  });
  it("parked for 10 minutes is not a hole", () => {
    const parked = [p(0, 0), p(1, 0.5), p(11, 0.5), p(12, 1)];
    expect(measureTrack(parked, 0, 12 * MIN).miles).not.toBeNull();
  });
});
