// Driver GPS tracking: point cleaning, Redis buffer, 5-minute bulk flush, track query.

// ---- in-memory stand-in for the ioredis client ---------------------------
const lists = new Map<string, string[]>();
const sets = new Map<string, Set<string>>();
const strings = new Map<string, string>();

const fakeRedisCommands = {
  rpush: (key: string, ...values: string[]) => {
    const list = lists.get(key) ?? [];
    list.push(...values);
    lists.set(key, list);
    return list.length;
  },
  lpush: (key: string, ...values: string[]) => {
    const list = lists.get(key) ?? [];
    for (const value of values) list.unshift(value);
    lists.set(key, list);
    return list.length;
  },
  lpop: (key: string, count: number) => {
    const list = lists.get(key) ?? [];
    if (!list.length) return null;
    const taken = list.splice(0, count);
    if (!list.length) lists.delete(key);
    return taken;
  },
  lrange: (key: string) => [...(lists.get(key) ?? [])],
  sadd: (key: string, member: string) => {
    const set = sets.get(key) ?? new Set<string>();
    set.add(member);
    sets.set(key, set);
    return 1;
  },
  srem: (key: string, member: string) => (sets.get(key)?.delete(member) ? 1 : 0),
  smembers: (key: string) => [...(sets.get(key) ?? [])],
  set: (key: string, value: string) => (strings.set(key, value), "OK"),
  get: (key: string) => strings.get(key) ?? null,
  expire: () => 1,
  // only the clean-if-empty script is used
  eval: (_script: string, _n: number, listKey: string, setKey: string, member: string) =>
    (lists.get(listKey) ?? []).length === 0 ? fakeRedisCommands.srem(setKey, member) : 0,
};

const fakeRedis: any = {
  ...Object.fromEntries(
    Object.entries(fakeRedisCommands).map(([name, fn]) => [
      name,
      jest.fn(async (...args: any[]) => (fn as any)(...args)),
    ]),
  ),
  pipeline: () => {
    const queued: Array<() => unknown> = [];
    const pipe: any = new Proxy(
      {},
      {
        get: (_t, name: string) => {
          if (name === "exec") {
            return async () => queued.map((run) => [null, run()]);
          }
          return (...args: any[]) => {
            queued.push(() => (fakeRedisCommands as any)[name](...args));
            return pipe;
          };
        },
      },
    );
    return pipe;
  },
};
jest.mock("../../src/config/redis.config", () => ({ __esModule: true, default: fakeRedis }));

const onDuty = jest.fn(async () => true);
jest.mock("../../src/app/modules/driverduty", () => ({
  isDriverOnDuty: (...a: any[]) => (onDuty as any)(...a),
}));

const bulkWrite = jest.fn(async (..._args: any[]) => ({}));
let storedBuckets: any[] = [];
const findCalls: any[] = [];
jest.mock("../../src/app/modules/drivertracking/drivertracking.model", () => ({
  DriverLocation: {
    bulkWrite: (...a: any[]) => bulkWrite(...a),
    find: (filter: any) => {
      findCalls.push(filter);
      const q: any = { select: () => q, lean: async () => storedBuckets };
      return q;
    },
  },
}));

import { flushTrackingToDB } from "../../src/app/modules/drivertracking/drivertracking.processor";
import { DriverTrackingServices } from "../../src/app/modules/drivertracking/drivertracking.service";
import {
  distanceMeters,
  normalizeIncomingPoint,
  summarizeTrack,
  thinPoints,
} from "../../src/app/modules/drivertracking/drivertracking.utils";
import {
  TRACKING_DIRTY_SET,
  trackingBufferKey,
} from "../../src/app/modules/drivertracking/drivertracking.constants";

const DRIVER = "507f1f77bcf86cd799439022";
const asDriver: any = { id: DRIVER, role: "DRIVER" };
const MINUTE = 60 * 1000;
const NOW = Date.UTC(2026, 11, 5, 15, 30, 0);
// ~0.0009 deg latitude ≈ 100 m
const fix = (minutesAgo: number, latOffset = 0, speedMps: number | null = 10) => ({
  lat: 37.5407 + latOffset,
  lng: -77.436,
  speed: speedMps,
  accuracy: 8,
  timestamp: new Date(NOW - minutesAgo * MINUTE).toISOString(),
});

beforeEach(() => {
  lists.clear();
  sets.clear();
  strings.clear();
  storedBuckets = [];
  findCalls.length = 0;
  bulkWrite.mockReset().mockResolvedValue({});
  onDuty.mockResolvedValue(true);
  jest.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => jest.restoreAllMocks());

describe("point cleaning", () => {
  it("converts GPS m/s to mph and keeps good fixes", () => {
    const point = normalizeIncomingPoint(fix(1, 0, 10), NOW);
    expect(point).toMatchObject({ lat: 37.5407, lng: -77.436, spd: 22.4 });
  });

  it.each([
    ["bad latitude", { ...fix(1), lat: 123 }],
    ["missing timestamp", { ...fix(1), timestamp: undefined }],
    ["poor accuracy", { ...fix(1), accuracy: 500 }],
    ["older than 24h", fix(25 * 60)],
    ["in the future", fix(-10)],
    ["impossible speed", fix(1, 0, 120)],
    ["null island", { ...fix(1), lat: 0, lng: 0 }],
  ])("drops %s", (_label, raw) => {
    expect(normalizeIncomingPoint(raw as any, NOW)).toBeNull();
  });

  it("keeps about one point per minute", () => {
    const raw = [0, 10, 20, 60, 70, 120].map((seconds) => ({
      t: NOW + seconds * 1000,
      lat: 37.54 + seconds * 0.00001,
      lng: -77.43,
      spd: 20,
    }));
    const { kept } = thinPoints(raw, null);
    expect(kept.map((p) => (p.t - NOW) / 1000)).toEqual([0, 60, 120]);
  });

  it("thins parked minutes but keeps a 10-minute heartbeat", () => {
    const parked = Array.from({ length: 15 }, (_, minute) => ({
      t: NOW + minute * MINUTE,
      lat: 37.54,
      lng: -77.43,
      spd: 0,
    }));
    const { kept } = thinPoints(parked, null);
    expect(kept.map((p) => (p.t - NOW) / MINUTE)).toEqual([0, 10]);
  });

  it("fills a missing speed from the distance to the previous point", () => {
    const { kept } = thinPoints(
      [
        { t: NOW, lat: 37.54, lng: -77.43, spd: null },
        { t: NOW + MINUTE, lat: 37.54 + 0.009, lng: -77.43, spd: null },
      ],
      null,
    );
    // ~1 km in 60 s ≈ 37 mph
    expect(kept[1].spd).toBeGreaterThan(35);
    expect(kept[1].spd).toBeLessThan(39);
  });

  it("summarizes distance and speeds", () => {
    const points = [
      { t: NOW, lat: 37.54, lng: -77.43, spd: 0 },
      { t: NOW + MINUTE, lat: 37.549, lng: -77.43, spd: 30 },
      { t: NOW + 2 * MINUTE, lat: 37.558, lng: -77.43, spd: 40 },
    ];
    const summary = summarizeTrack(points);
    const miles = (distanceMeters(points[0], points[2]) / 1609.344).toFixed(2);
    expect(summary).toMatchObject({
      pointCount: 3,
      distanceMiles: Number(miles),
      maxSpeedMph: 40,
      avgMovingSpeedMph: 35,
    });
  });
});

describe("recording locations (no MongoDB write)", () => {
  it("buffers cleaned points in Redis and marks the driver dirty", async () => {
    const result = await DriverTrackingServices.recordDriverLocations(asDriver, {
      points: [fix(4, 0), fix(3, 0.001), fix(2, 0.002), { ...fix(1), lat: "x" }],
    });
    expect(result).toEqual({ accepted: 3, skipped: 1 });
    expect(lists.get(trackingBufferKey(DRIVER))).toHaveLength(3);
    expect(sets.get(TRACKING_DIRTY_SET)?.has(DRIVER)).toBe(true);
    expect(bulkWrite).not.toHaveBeenCalled();
  });

  it("does not store a point twice when the app re-sends a batch", async () => {
    const batch = { points: [fix(3, 0), fix(2, 0.001)] };
    await DriverTrackingServices.recordDriverLocations(asDriver, batch);
    const again = await DriverTrackingServices.recordDriverLocations(asDriver, batch);
    expect(again.accepted).toBe(0);
    expect(lists.get(trackingBufferKey(DRIVER))).toHaveLength(2);
  });

  it("rejects a driver who is off duty", async () => {
    onDuty.mockResolvedValue(false);
    await expect(
      DriverTrackingServices.recordDriverLocations(asDriver, { points: [fix(1)] }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(lists.size).toBe(0);
  });

  it.each([[[]], [Array.from({ length: 61 }, () => fix(1))], ["nope"]])(
    "rejects a bad points payload",
    async (points) => {
      await expect(
        DriverTrackingServices.recordDriverLocations(asDriver, { points }),
      ).rejects.toMatchObject({ statusCode: 400 });
    },
  );
});

describe("5-minute flush", () => {
  it("writes every driver's buffer with ONE bulkWrite of hourly buckets", async () => {
    const other = "507f1f77bcf86cd799439033";
    const hour = Date.UTC(2026, 11, 5, 14, 0, 0);
    const push = (driverId: string, minute: number) => {
      fakeRedisCommands.rpush(
        trackingBufferKey(driverId),
        JSON.stringify({ t: hour + minute * MINUTE, lat: 37.5, lng: -77.4, spd: 20 }),
      );
      fakeRedisCommands.sadd(TRACKING_DIRTY_SET, driverId);
    };
    [55, 58, 61, 64].forEach((m) => push(DRIVER, m)); // spans 14:00 and 15:00
    [10].forEach((m) => push(other, m));

    const result = await flushTrackingToDB();

    expect(bulkWrite).toHaveBeenCalledTimes(1);
    const ops = bulkWrite.mock.calls[0][0] as any[];
    expect(ops).toHaveLength(3);
    expect(ops.every((op) => op.updateOne.upsert)).toBe(true);
    const driverOps = ops.filter((op) => String(op.updateOne.filter.driverId) === DRIVER);
    expect(driverOps.map((op) => op.updateOne.update.$inc.count).sort()).toEqual([2, 2]);
    expect(result).toEqual({ drivers: 2, points: 5, buckets: 3 });
    expect(lists.size).toBe(0);
    expect(sets.get(TRACKING_DIRTY_SET)?.size).toBe(0);
  });

  it("puts points back in order when MongoDB fails", async () => {
    const raws = [1, 2, 3].map((m) => JSON.stringify({ t: NOW + m * MINUTE, lat: 1, lng: 1, spd: 0 }));
    fakeRedisCommands.rpush(trackingBufferKey(DRIVER), ...raws);
    fakeRedisCommands.sadd(TRACKING_DIRTY_SET, DRIVER);
    bulkWrite.mockRejectedValueOnce(new Error("mongo down"));

    await expect(flushTrackingToDB()).rejects.toThrow("mongo down");
    expect(lists.get(trackingBufferKey(DRIVER))).toEqual(raws);
    expect(sets.get(TRACKING_DIRTY_SET)?.has(DRIVER)).toBe(true);
  });

  it("does nothing when no driver has buffered points", async () => {
    await expect(flushTrackingToDB()).resolves.toEqual({ drivers: 0, points: 0, buckets: 0 });
    expect(bulkWrite).not.toHaveBeenCalled();
  });
});

describe("track query for the dashboard", () => {
  const from = new Date(Date.UTC(2026, 11, 5, 15, 0, 0)).toISOString();
  const to = new Date(Date.UTC(2026, 11, 5, 18, 0, 0)).toISOString();

  it("merges stored buckets with not-yet-flushed points, in range, de-duplicated", async () => {
    const at = (h: number, m: number) => new Date(Date.UTC(2026, 11, 5, h, m));
    storedBuckets = [
      {
        points: [
          { t: at(14, 59), lat: 37.5, lng: -77.4, spd: 10 }, // before window
          { t: at(15, 1), lat: 37.5, lng: -77.4, spd: 10 },
          { t: at(15, 2), lat: 37.51, lng: -77.4, spd: 30 },
        ],
      },
    ];
    fakeRedisCommands.rpush(
      trackingBufferKey(DRIVER),
      JSON.stringify({ t: at(15, 2).getTime(), lat: 37.51, lng: -77.4, spd: 30 }), // duplicate
      JSON.stringify({ t: at(15, 3).getTime(), lat: 37.52, lng: -77.4, spd: 45 }),
    );

    const track = await DriverTrackingServices.getDriverTrack(DRIVER, { from, to });

    expect(track.points.map((p) => p.t)).toEqual([
      at(15, 1).toISOString(),
      at(15, 2).toISOString(),
      at(15, 3).toISOString(),
    ]);
    expect(track.points[2]).toMatchObject({ speedMph: 45 });
    expect(track.summary).toMatchObject({ pointCount: 3, maxSpeedMph: 45 });
    expect(String(findCalls[0].driverId)).toBe(DRIVER);
    expect(findCalls[0].hour.$gte.toISOString()).toBe(from);
  });

  it.each([
    ["bad driver id", "abc", { from, to }],
    ["missing from", DRIVER, { to }],
    ["to before from", DRIVER, { from: to, to: from }],
    ["more than 24h", DRIVER, { from, to: "2026-12-07T18:00:00.000Z" }],
  ])("rejects %s", async (_label, driverId, query) => {
    await expect(
      DriverTrackingServices.getDriverTrack(driverId as string, query as any),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});
