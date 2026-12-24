// QA 12/22 round 6 #2: the Auto-Assign button said 26 (23 past trips, 2 on
// 12/28, 1 for today/tomorrow). The count (GET /booking/approved?autoAssign=true)
// and the worker (bulkAssignDrivers) must use one rule: today and tomorrow in
// Eastern time. This runs the real read path (QueryBuilder .filter()/.paginate()
// and the count) and the real worker, and compares the filters they send to Mongo.

/** Chainable fake of a Mongoose query that merges find() conditions like Mongoose. */
const makeQuery = (result: any, onCount?: (f: any) => void) => {
  let filter: Record<string, unknown> = {};
  const q: any = {};
  for (const name of ["select", "sort", "skip", "limit", "populate", "lean", "and"]) {
    q[name] = () => q;
  }
  q.find = (f: any = {}) => {
    filter = { ...filter, ...f };
    return q;
  };
  q.getFilter = () => filter;
  q.model = {
    countDocuments: async (f: any) => {
      onCount?.(f);
      return 1;
    },
  };
  q.exec = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  return q;
};

let countFilter: any;
let workerFilter: any;
jest.mock("../src/app/modules/booking/booking.model", () => ({
  Booking: {
    find: (f: any) => {
      // The worker selects "_id serviceDate pickupTime"; the list populates.
      const q = makeQuery([], (cf) => (countFilter = cf)).find(f);
      const select = q.select;
      q.select = (s: string) => {
        if (s.startsWith("_id serviceDate pickupTime")) workerFilter = f;
        return select(s);
      };
      return q;
    },
    findOneAndUpdate: () => makeQuery(null),
    updateMany: jest.fn(async () => ({})),
  },
}));
jest.mock("../src/app/modules/user", () => ({
  User: {
    find: () => makeQuery([{ _id: "64b7f0c2a1b2c3d4e5f60003", firstName: "D", lastName: "R" }]),
    findById: () => makeQuery(null),
  },
  assertRiderInScope: jest.fn(),
}));
jest.mock("../src/app/modules/driverduty", () => ({ isDriverOnDuty: async () => true }));
jest.mock("../src/helpers/dataScope", () => ({
  addScopeToFilter: jest.fn(),
  andInScope: (q: any) => q,
  getDataScope: jest.fn(async () => null),
  fundingSourceFilter: () => ({}),
  isFundingSourceInScope: () => true,
}));
jest.mock("../src/app/modules/driverrating", () => ({ Driverrating: { aggregate: async () => [] } }));
jest.mock("../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: jest.fn() },
  collectSystemLogChanges: () => [],
}));
jest.mock("../src/app/modules/booking/booking.events", () => ({ emitBookingStatus: jest.fn() }));

import { getAllApprovedBookingsFromDB } from "../src/app/modules/booking/booking.read.service";
import { bulkAssignDrivers } from "../src/app/modules/booking/booking.bulkAssign";
import { autoAssignBookingFilter } from "../src/app/modules/booking/booking.autoAssignWindow";

const admin = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "SUPER_ADMIN" } as any;
// 2026-12-22 08:37 UTC = 03:37 EST on the 22nd.
const NOW = Date.UTC(2026, 11, 22, 8, 37);

/** Tiny matcher for the operators these filters use. */
const matches = (filter: Record<string, any>, doc: Record<string, any>) =>
  Object.entries(filter).every(([key, cond]) => {
    const v = doc[key] ?? null;
    if (cond && typeof cond === "object" && !Array.isArray(cond)) {
      if ("$in" in cond && !cond.$in.includes(v)) return false;
      if ("$nin" in cond && cond.$nin.includes(v)) return false;
      if ("$gte" in cond && !(v >= cond.$gte)) return false;
      if ("$lte" in cond && !(v <= cond.$lte)) return false;
      return true;
    }
    return v === cond;
  });

// The QA data: 23 past, 1 today/tomorrow, 2 on 12/28 (all unassigned + approved).
const trip = (serviceDate: string) => ({
  isApproved: "approved",
  bookingStatus: "confirmed",
  driverId: null,
  willCallStatus: null,
  serviceDate,
});
const QA_TRIPS = [
  ...Array.from({ length: 23 }, (_, i) => trip(`2026-12-${String(i % 21 + 1).padStart(2, "0")}`)),
  trip("2026-12-23"),
  trip("2026-12-28"),
  trip("2026-12-28"),
];

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "setImmediate"] });
  countFilter = undefined;
  workerFilter = undefined;
});
afterEach(() => jest.useRealTimers());

describe("Auto-Assign count = what the worker assigns (QA round 6 #2)", () => {
  it("the button's request counts only today and tomorrow (Eastern)", async () => {
    await getAllApprovedBookingsFromDB(admin, {
      page: "1",
      limit: "1",
      unassign: "true",
      autoAssign: "true",
    });
    expect(countFilter.serviceDate).toEqual({ $gte: "2026-12-22", $lte: "2026-12-23" });
    expect(QA_TRIPS.filter((t) => matches(countFilter, t))).toHaveLength(1);
  });

  it("a serviceDate or unassign=false in the query cannot widen the window", async () => {
    await getAllApprovedBookingsFromDB(admin, {
      autoAssign: "true",
      unassign: "false",
      serviceDate: "2026-12-28",
    });
    expect(countFilter.serviceDate).toEqual({ $gte: "2026-12-22", $lte: "2026-12-23" });
    expect(countFilter.driverId).toEqual({ $in: [null] });
  });

  it("without autoAssign the list is unchanged (all unassigned trips)", async () => {
    await getAllApprovedBookingsFromDB(admin, { unassign: "true" });
    expect(countFilter.serviceDate).toBeUndefined();
    expect(QA_TRIPS.filter((t) => matches(countFilter, t))).toHaveLength(26);
  });

  it("the worker uses the same filter as the count", async () => {
    await getAllApprovedBookingsFromDB(admin, { unassign: "true", autoAssign: "true" });
    await expect(bulkAssignDrivers(admin, {})).rejects.toThrow(/No unassigned trips for today and tomorrow/);
    const shared = autoAssignBookingFilter(NOW);
    for (const key of Object.keys(shared)) {
      expect(workerFilter[key]).toEqual(shared[key]);
      expect(countFilter[key]).toEqual(shared[key]);
    }
    expect(QA_TRIPS.filter((t) => matches(workerFilter, t))).toHaveLength(1);
  });
});
