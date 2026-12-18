// QA-17 data scope on bookings: a Chesterfield dispatcher can't list, open,
// change, create, assign or export Fulton's trips, and dashboard numbers count
// only Chesterfield. Unscoped users are unchanged (covered by sys-booking).

type Call = { name: string; args: any[] };
let calls: Call[] = [];
const callsOf = (name: string) => calls.filter((c) => c.name === name);

const makeQuery = (result: any, label = "") => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate", "lean", "and"]) {
    q[name] = (...args: any[]) => (calls.push({ name: `${label}${name}`, args }), q);
  }
  q.exec = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  q.getFilter = () => ({});
  q.model = { countDocuments: async () => 0 };
  return q;
};

const BOOKING = "64b7f0c2a1b2c3d4e5f6b001";
const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const CHESTERFIELD = "64b7f0c2a1b2c3d4e5f6c001";
const FULTON = "64b7f0c2a1b2c3d4e5f6c002";
const dispatcher = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "DISPATCHER" };

let bookingDoc: any;
const makeDoc = (over: any = {}) => {
  const doc: any = {
    _id: BOOKING,
    userId: RIDER,
    driverId: null,
    bookingStatus: "confirmed",
    serviceDate: "2099-01-01",
    pickupTime: "10:00",
    countyId: FULTON,
    ...over,
  };
  doc.toObject = () => {
    const { toObject: _t, ...rest } = doc;
    return rest;
  };
  return doc;
};

const countDocuments = jest.fn(async (_f?: any) => 3);
const aggregate = jest.fn(async (_p?: any) => []);
const findOneAndUpdate = jest.fn();
jest.mock("../../src/app/modules/booking/booking.model", () => ({
  Booking: {
    find: (...args: any[]) => {
      calls.push({ name: "Booking.find", args });
      return makeQuery([], "");
    },
    findById: (id: string) => {
      const doc = id === BOOKING ? bookingDoc : null;
      const p: any = Promise.resolve(doc);
      p.populate = () => p;
      p.select = () => p;
      p.lean = async () => (doc ? doc.toObject() : null);
      return p;
    },
    findOneAndUpdate: (...a: any[]) => findOneAndUpdate(...a),
    updateOne: jest.fn(async () => ({})),
    create: jest.fn(),
    countDocuments: (f: any) => countDocuments(f),
    aggregate: (p: any) => aggregate(p),
    populate: async (rows: any) => rows,
  },
}));
jest.mock("../../src/app/modules/driverrating", () => ({
  Driverrating: { aggregate: async () => [] },
}));
const userCount = jest.fn(async (_f?: any) => 9);
jest.mock("../../src/app/modules/user", () => ({
  User: {
    find: () => makeQuery([{ _id: "64b7f0c2a1b2c3d4e5f60003", firstName: "D" }], "User."),
    findOne: (f: any) => makeQuery({ _id: f?._id }, "User.findOne."),
    findById: (id: string) => makeQuery({ _id: id, role: "DISPATCHER" }),
    countDocuments: (f: any) => userCount(f),
  },
  // Scope helpers are re-exported by the module index: use the user.scope mock.
  riderScopeFilter: (...a: any[]) => jest.requireMock("../../src/app/modules/user/user.scope").riderScopeFilter(...a),
  assertRiderInScope: (...a: any[]) =>
    jest.requireMock("../../src/app/modules/user/user.scope").assertRiderInScope(...a),
}));
const RIDER_SCOPE = { $or: ["riders-in-scope"] };
const assertRiderInScope = jest.fn(async (..._a: any[]) => undefined);
jest.mock("../../src/app/modules/user/user.scope", () => ({
  riderScopeFilter: async (scope: any) => (scope ? RIDER_SCOPE : {}),
  assertRiderInScope: (...a: any[]) => assertRiderInScope(...a),
}));
jest.mock("../../src/app/modules/driverduty", () => ({ isDriverOnDuty: async () => true }));
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: { findById: () => makeQuery(null), find: () => makeQuery([]) },
}));
let rulesCounty = FULTON;
jest.mock("../../src/app/modules/booking/booking.contractRules", () => ({
  assertContractRulesBeforePrice: async () => ({
    county: { _id: rulesCounty, payersId: null, programRules: {} },
    zone: "inside",
    violations: [],
    overridden: false,
  }),
  assertMaxMilesAfterQuote: () => [],
  companionChargeFor: () => 0,
  evaluateContractRules: jest.fn(),
}));
const getTripPrice = jest.fn();
jest.mock("../../src/app/modules/booking/pricing/tripQuote", () => ({
  getTripPrice: (i: any) => getTripPrice(i),
}));
jest.mock("../../src/app/modules/booking/booking.copay", () => ({
  handlePayment: jest.fn(),
  chargeCopayOnArrival: jest.fn(),
}));
jest.mock("../../src/app/modules/booking/booking.events", () => ({
  emitBookingStatus: jest.fn(),
  bookingStatusCopy: () => ({ title: "t", body: "b" }),
}));
jest.mock("../../src/app/modules/recentAddress", () => ({
  RecentAddressServices: { recordAddresses: jest.fn() },
}));
jest.mock("../../src/app/modules/tripActivity", () => ({
  TripActivityServices: { recordTripActivity: jest.fn() },
}));
jest.mock("../../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: jest.fn() },
  collectSystemLogChanges: () => [],
}));
jest.mock("../../src/helpers/notificationsHelper", () => ({
  sendNotifications: jest.fn(),
  sendPushNotification: jest.fn(),
  notifyAdmins: jest.fn(),
  notifyStaff: jest.fn(async () => 1),
}));
const runExportJob = jest.fn(async (_name: string, data: any) => data);
jest.mock("../../src/helpers/runExportJob", () => ({
  runExportJob: (n: string, d: any) => runExportJob(n, d),
}));
jest.mock("../../src/queue/export.queue", () => ({ EXPORT_TRIP_HISTORY_JOB: "export-trip-history" }));
jest.mock("../../src/queue/booking.queue", () => ({}));
jest.mock("../../src/shared/tabularExport", () => ({
  exportTypeFromQuery: () => "csv",
  writeTabularExport: jest.fn(async () => ({ fileName: "x.csv" })),
}));
jest.mock("../../src/app/modules/booking/booking.export", () => ({
  getExportableTripColumns: () => [],
  tripHistoryTable: () => ({ columns: [], rows: [] }),
}));
jest.mock("../../src/firebase", () => ({}));
jest.mock("../../src/config/redis.config", () => ({ RedisClient: {} }));
jest.mock("../../src/redis/redis.service", () => ({ redisService: {} }));

// The scope under test: Chesterfield only (null = all data).
let scope: any = null;
jest.mock("../../src/helpers/dataScope", () => {
  const actual = jest.requireActual("../../src/helpers/dataScope");
  return { ...actual, getDataScope: async () => scope };
});

import { Types } from "mongoose";
import { BookingServices } from "../../src/app/modules/booking/booking.service";
import { buildTripHistoryFile } from "../../src/app/modules/booking/booking.tripHistory.service";
import { bulkAssignDrivers } from "../../src/app/modules/booking/booking.bulkAssign";
import { DashboardServices } from "../../src/app/modules/dashboard/dashboard.service";
import { ScheduledServices } from "../../src/app/modules/scheduled/scheduled.service";
import { BookingController } from "../../src/app/modules/booking/booking.controller";

const CHESTERFIELD_SCOPE = {
  countyIds: [new Types.ObjectId(CHESTERFIELD)],
  includePrivatePay: false,
};
const inScope = { countyId: { $in: CHESTERFIELD_SCOPE.countyIds } };
const hasScopeAnd = (filter: any) =>
  JSON.stringify(filter?.$and ?? []).includes(CHESTERFIELD) &&
  !JSON.stringify(filter?.$and ?? []).includes(FULTON);

beforeEach(() => {
  calls = [];
  jest.clearAllMocks();
  scope = CHESTERFIELD_SCOPE;
  bookingDoc = makeDoc();
  rulesCounty = FULTON;
});

describe("booking lists", () => {
  it("pending and approved lists add the scope as $and (count included)", async () => {
    await BookingServices.getAllBookingsFromDB(dispatcher as any, { countyId: FULTON });
    await BookingServices.getAllApprovedBookingsFromDB(dispatcher as any, {});
    const ands = callsOf("and").map((c) => c.args[0]);
    expect(ands).toEqual([[inScope], [inScope]]);
  });

  it("all data: no extra condition", async () => {
    scope = null;
    await BookingServices.getAllBookingsFromDB(dispatcher as any, {});
    expect(callsOf("and")).toHaveLength(0);
  });

  it("scheduled board and rider history only show the scope", async () => {
    await BookingServices.getScheduledBookingsFromDB({}, dispatcher as any);
    await BookingServices.getSingleRiderBookingHistoryFromDB(RIDER, dispatcher as any);
    const [scheduled, history] = callsOf("Booking.find").map((c) => c.args[0]);
    expect(scheduled.countyId).toEqual(inScope.countyId);
    expect(history.countyId).toEqual(inScope.countyId);
    expect(assertRiderInScope).toHaveBeenCalledWith(scope, RIDER);
  });
});

describe("one booking", () => {
  it("a Fulton trip opens as not found; a Chesterfield trip opens", async () => {
    expect(await BookingServices.getBookingByIdFromDB(BOOKING, dispatcher as any)).toEqual([]);
    bookingDoc = makeDoc({ countyId: CHESTERFIELD });
    const found: any = await BookingServices.getBookingByIdFromDB(BOOKING, dispatcher as any);
    expect(found._id).toBe(BOOKING);
  });

  it("changing a Fulton trip is 404; moving a trip to Fulton is 403", async () => {
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { bookingStatus: "cancelled" } as any, dispatcher as any),
    ).rejects.toMatchObject({ statusCode: 404 });

    bookingDoc = makeDoc({ countyId: CHESTERFIELD });
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { countyId: FULTON } as any, dispatcher as any),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("Will Call return on a Fulton trip is 404", async () => {
    await expect(
      BookingServices.requestWillCallReturn(dispatcher as any, BOOKING),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("Manual Dispatch under Fulton is refused before pricing", async () => {
    await expect(
      BookingServices.createBookingIntoDB(dispatcher as any, {
        userId: RIDER,
        pickupLocation: [-77.4, 37.5],
        dropOffLocation: [-77.5, 37.6],
        serviceDate: "2099-01-01",
        pickupTime: "10:00",
        appointmentTime: "11:00",
        tripType: "one-way",
        passengerSeats: 1,
      } as any),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(getTripPrice).not.toHaveBeenCalled();
  });
});

describe("assign and export", () => {
  it("bulk assign only picks the scope's trips", async () => {
    await expect(bulkAssignDrivers(dispatcher as any, { countyId: FULTON } as any)).rejects.toThrow(
      /No unassigned bookings/,
    );
    const filter = callsOf("Booking.find")[0].args[0];
    expect(hasScopeAnd(filter)).toBe(true);
  });

  it("trip history list, and the export job carries the scope (client keys dropped)", async () => {
    await BookingServices.getTripHistoryFromDB(dispatcher as any, {});
    expect(hasScopeAnd(callsOf("Booking.find")[0].args[0])).toBe(true);

    const job: any = await BookingServices.getTripHistoryInExcelFromDB(dispatcher as any, {
      scopeCountyIds: FULTON,
      scopePrivatePay: "1",
    });
    expect(job.query.scopeCountyIds).toBe(CHESTERFIELD);
    expect(job.query.scopePrivatePay).toBe("0");

    calls = [];
    await buildTripHistoryFile("DISPATCHER", job.query);
    expect(hasScopeAnd(callsOf("Booking.find")[0].args[0])).toBe(true);
  });
});

describe("dashboard numbers and today's schedule", () => {
  it("overview counts only the scope's trips and riders", async () => {
    await DashboardServices.dashboardOverviewFromDB(dispatcher as any);
    for (const [filter] of countDocuments.mock.calls) expect(hasScopeAnd(filter)).toBe(true);
    expect(userCount.mock.calls[0][0]).toMatchObject({ role: "USER", ...RIDER_SCOPE });
  });

  it("admin overview and trip distribution count only the scope", async () => {
    await DashboardServices.getAdminTripDistributionFromDB(dispatcher as any);
    expect(countDocuments.mock.calls.length).toBe(24);
    for (const [filter] of countDocuments.mock.calls) expect(hasScopeAnd(filter)).toBe(true);
  });

  it("pending trips and today's schedule are scoped", async () => {
    await DashboardServices.pendingTripsFromDB({}, dispatcher as any);
    expect(aggregate.mock.calls[0][0][0].$match.countyId).toEqual(inScope.countyId);
    await ScheduledServices.getTodayScheduledTripsOnboardingFromDB(dispatcher as any);
    expect(hasScopeAnd(aggregate.mock.calls[1][0][0].$match)).toBe(true);
    await ScheduledServices.getAllBookingScheduledTodayFromDB({}, dispatcher as any);
    expect(hasScopeAnd(callsOf("Booking.find").pop()!.args[0])).toBe(true);
  });
});

describe("fare quote and contract pre-check", () => {
  const run = (handler: any, body: any) =>
    new Promise<{ body?: any; error?: any }>((resolve) => {
      const res: any = { status: () => res, json: (b: any) => resolve({ body: b }) };
      handler({ body, user: dispatcher, query: {}, params: {} }, res, (error: any) =>
        resolve({ error }),
      );
    });
  const trip = { pickup: [-77.4, 37.5], dropoff: [-77.5, 37.6], tripType: "one-way" };
  const evaluate = jest.requireMock("../../src/app/modules/booking/booking.contractRules")
    .evaluateContractRules as jest.Mock;

  it("another Funding Source can't be priced (asked for or resolved)", async () => {
    const asked = await run(BookingController.calculateTotalTripPrice, { ...trip, countyId: FULTON });
    expect(asked.error).toMatchObject({ statusCode: 403 });
    const resolved = await run(BookingController.calculateTotalTripPrice, trip);
    expect(resolved.error).toMatchObject({ statusCode: 403 });
    expect(getTripPrice).not.toHaveBeenCalled();
  });

  it("a rider outside the scope can't be priced", async () => {
    assertRiderInScope.mockRejectedValueOnce(Object.assign(new Error("nf"), { statusCode: 404 }));
    const { error } = await run(BookingController.calculateTotalTripPrice, {
      ...trip,
      countyId: CHESTERFIELD,
      userId: RIDER,
    });
    expect(error).toMatchObject({ statusCode: 404 });
  });

  it("contract pre-check refuses another Funding Source, also when resolved from the pickup", async () => {
    evaluate.mockResolvedValue({ county: { _id: FULTON }, zone: "inside", violations: [] });
    const { error } = await run(BookingController.checkContractRules, trip);
    expect(error).toMatchObject({ statusCode: 403 });

    evaluate.mockResolvedValue({ county: { _id: CHESTERFIELD }, zone: "inside", violations: [] });
    const ok = await run(BookingController.checkContractRules, trip);
    expect(ok.body.data.countyId).toBe(CHESTERFIELD);
  });
});
