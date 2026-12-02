// System review, booking module. Attack cases written first against the old
// code (they failed), then the module was fixed until they pass.

type Call = { name: string; args: any[] };
let calls: Call[] = [];
const callsOf = (name: string) => calls.filter((c) => c.name === name);

/** Chainable fake of a Mongoose query that records every call. */
const makeQuery = (result: any, label = "") => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate", "lean"]) {
    q[name] = (...args: any[]) => (calls.push({ name: `${label}${name}`, args }), q);
  }
  q.exec = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  q.getFilter = () => ({});
  q.model = { countDocuments: async () => (Array.isArray(result) ? result.length : 0) };
  return q;
};

const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const OTHER_RIDER = "64b7f0c2a1b2c3d4e5f60002";
const DRIVER = "64b7f0c2a1b2c3d4e5f60003";
const OTHER_DRIVER = "64b7f0c2a1b2c3d4e5f60004";
const BOOKING = "64b7f0c2a1b2c3d4e5f6b001";
const COUNTY = "64b7f0c2a1b2c3d4e5f6c001";
const FREE_COUNTY = "64b7f0c2a1b2c3d4e5f6c999";

const rider = { id: RIDER, role: "USER" };
const driver = { id: DRIVER, role: "DRIVER" };
const admin = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "SUPER_ADMIN" };

// ---------- mocks ----------
let bookingDoc: any;
const makeDoc = (over: any = {}) => {
  const doc: any = {
    _id: BOOKING,
    userId: RIDER,
    driverId: DRIVER,
    bookingStatus: "assigned",
    paymentStatus: "pending",
    serviceDate: "2099-01-01",
    pickupTime: "10:00",
    ...over,
  };
  doc.toObject = () => {
    const { toObject: _t, ...rest } = doc;
    return rest;
  };
  return doc;
};

const findOneAndUpdate = jest.fn();
const findByIdAndUpdate = jest.fn();
const bookingCreate = jest.fn(async (doc: any) => ({
  _id: BOOKING,
  ...doc,
  toObject: () => doc,
}));
const countDocuments = jest.fn(async (_f?: any) => 7);
const ratingAggregate = jest.fn(async (_p?: any) => [{ _id: null, avg: 4.5 }]);
const ratingFind = jest.fn((_f?: any) => makeQuery([{ rating: 4 }, { rating: 5 }], "Rating."));

jest.mock("../../src/app/modules/booking/booking.model", () => ({
  Booking: {
    find: (...args: any[]) => {
      calls.push({ name: "Booking.find", args });
      return makeQuery([], "");
    },
    findById: (id: string) => {
      calls.push({ name: "Booking.findById", args: [id] });
      if (!/^[0-9a-f]{24}$/i.test(String(id))) {
        const err: any = new Error(`Cast to ObjectId failed for value "${id}"`);
        err.name = "CastError";
        const rejected: any = Promise.reject(err);
        rejected.catch(() => undefined);
        rejected.populate = () => rejected;
        rejected.lean = () => rejected;
        rejected.select = () => rejected;
        return rejected;
      }
      const doc = id === BOOKING ? bookingDoc : null;
      const plain = doc ? doc.toObject() : null;
      const p: any = Promise.resolve(doc);
      p.populate = () => p;
      p.select = () => p;
      p.lean = async () => plain;
      return p;
    },
    findOneAndUpdate: (...a: any[]) => findOneAndUpdate(...a),
    findByIdAndUpdate: (...a: any[]) => findByIdAndUpdate(...a),
    updateOne: jest.fn(async () => ({})),
    create: (...a: any[]) => bookingCreate(...(a as [any])),
    countDocuments: (...a: any[]) => countDocuments(...(a as [any])),
    deleteMany: jest.fn(),
  },
}));
jest.mock("../../src/app/modules/driverrating", () => ({
  Driverrating: {
    find: (...a: any[]) => ratingFind(...(a as [any])),
    aggregate: (...a: any[]) => ratingAggregate(...(a as [any])),
  },
}));
const userFind = jest.fn((..._a: any[]) => makeQuery([], "User."));
jest.mock("../../src/app/modules/user", () => ({
  User: {
    find: (...a: any[]) => userFind(...a),
    findById: (id: string) =>
      makeQuery({ _id: id, role: id === RIDER ? "USER" : id === DRIVER ? "DRIVER" : "SUPER_ADMIN" }),
  },
}));
const isDriverOnDuty = jest.fn(async () => true);
jest.mock("../../src/app/modules/driverduty", () => ({
  isDriverOnDuty: (...a: any[]) => (isDriverOnDuty as any)(...a),
}));
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: { findById: () => makeQuery(null) },
}));
const assertRules = jest.fn(async (_i: any) => ({
  county: { _id: COUNTY, payersId: null },
  zone: "inside",
  violations: [],
  overridden: false,
}));
jest.mock("../../src/app/modules/booking/booking.contractRules", () => ({
  assertContractRulesBeforePrice: (i: any) => assertRules(i),
  assertMaxMilesAfterQuote: () => [],
  companionChargeFor: () => 0,
  evaluateContractRules: jest.fn(),
}));
const getTripPrice = jest.fn(async (_i: any) => ({
  zone: "inside",
  billingMileage: 3,
  fundingSourceCharge: 10,
  organizationContribution: 10,
  passengerCoPay: 2,
  totalPrice: 12,
}));
jest.mock("../../src/app/modules/booking/pricing/tripQuote", () => ({
  getTripPrice: (i: any) => getTripPrice(i),
}));
const handlePayment = jest.fn();
jest.mock("../../src/app/modules/booking/booking.copay", () => ({
  handlePayment: (...a: any[]) => handlePayment(...a),
  chargeCopayOnArrival: jest.fn(),
}));
jest.mock("../../src/app/modules/booking/booking.events", () => ({
  emitBookingStatus: jest.fn(),
  bookingStatusCopy: () => ({ title: "t", body: "b" }),
}));
jest.mock("../../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: jest.fn() },
  collectSystemLogChanges: () => [],
}));
jest.mock("../../src/helpers/notificationsHelper", () => ({
  sendNotifications: jest.fn(),
  sendPushNotification: jest.fn(),
  notifyAdmins: jest.fn(),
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

import { BookingServices } from "../../src/app/modules/booking/booking.service";
import { buildTripHistoryFile } from "../../src/app/modules/booking/booking.tripHistory.service";
import { presentBookingForViewer } from "../../src/app/modules/booking/booking.presenter";

beforeEach(() => {
  calls = [];
  bookingDoc = makeDoc();
  jest.clearAllMocks();
  findOneAndUpdate.mockImplementation(async (_f: any, update: any) =>
    makeDoc({ ...bookingDoc.toObject(), ...update }),
  );
  findByIdAndUpdate.mockImplementation(async (_id: any, update: any) =>
    makeDoc({ ...bookingDoc.toObject(), ...update }),
  );
});

const lastFilter = () => callsOf("Booking.find").slice(-1)[0]?.args[0];

// =====================================================================
describe("GET /booking/:id — IDOR", () => {
  it("a rider can't read another rider's booking", async () => {
    bookingDoc = makeDoc({ userId: OTHER_RIDER });
    await expect(BookingServices.getBookingByIdFromDB(BOOKING, rider as any)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it("a driver can't read a trip assigned to someone else", async () => {
    bookingDoc = makeDoc({ driverId: { _id: OTHER_DRIVER } });
    await expect(BookingServices.getBookingByIdFromDB(BOOKING, driver as any)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it("owner and staff can read it", async () => {
    await expect(BookingServices.getBookingByIdFromDB(BOOKING, rider as any)).resolves.toBeTruthy();
    await expect(BookingServices.getBookingByIdFromDB(BOOKING, admin as any)).resolves.toBeTruthy();
  });

  it("malformed id is a 400, not a 500 CastError", async () => {
    await expect(
      BookingServices.getBookingByIdFromDB("not-an-id", admin as any),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("driver rating is averaged in MongoDB (no full rating download) and counts only completed trips", async () => {
    bookingDoc = makeDoc({ driverId: { _id: DRIVER, firstName: "D" } }); // populated
    const result: any = await BookingServices.getBookingByIdFromDB(BOOKING, admin as any);
    expect(ratingFind).not.toHaveBeenCalled();
    expect(ratingAggregate).toHaveBeenCalledTimes(1);
    expect(countDocuments.mock.calls[0][0]).toMatchObject({ bookingStatus: "completed" });
    expect(result.driverId.driverRating).toBe(4.5);
  });
});

// =====================================================================
describe("GET /booking/approved — unbounded list", () => {
  it("is paginated and the page size is capped", async () => {
    await BookingServices.getAllApprovedBookingsFromDB(admin as any, { limit: "100000" });
    expect(callsOf("limit")).toHaveLength(1);
    expect(callsOf("limit")[0].args[0]).toBeLessThanOrEqual(100);
    expect(callsOf("skip")).toHaveLength(1);
  });

  it("badge request (limit=1) reads one row", async () => {
    await BookingServices.getAllApprovedBookingsFromDB(admin as any, { page: "1", limit: "1" });
    expect(callsOf("limit")[0].args[0]).toBe(1);
  });
});

// =====================================================================
describe("rider-name search — unbounded user lookup", () => {
  it("caps how many users a search term can expand into", async () => {
    await BookingServices.getAllApprovedBookingsFromDB(admin as any, { searchTerm: "a" });
    expect(userFind).toHaveBeenCalled();
    const limit = callsOf("User.limit")[0]?.args[0];
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(1000);
  });
});

// =====================================================================
describe("GET /booking/my — owner filter", () => {
  it("?userId=<victim> / ?driverId= can't be used to read someone else's trips", async () => {
    await BookingServices.getAllMyBookingsFromDB(rider as any, {
      userId: OTHER_RIDER,
      driverId: OTHER_DRIVER,
      bookingStatus: "completed",
    });
    // every find() the service issues must keep the rider pinned
    const finds = [...callsOf("Booking.find"), ...callsOf("find")].map((c) => c.args[0]);
    const lastUserId = finds.map((f) => f?.userId).filter(Boolean).slice(-1)[0];
    expect(String(lastUserId)).toBe(RIDER);
    expect(finds.some((f) => f && "driverId" in f)).toBe(false);
  });
});

describe("GET /booking/history — every role sees only what it may", () => {
  it("a rider only gets their own trips, whatever they put in the query", async () => {
    await BookingServices.getTripHistoryFromDB(rider as any, {
      userId: OTHER_RIDER,
      driverId: OTHER_DRIVER,
    });
    const filter = lastFilter();
    expect(String(filter.userId)).toBe(RIDER);
    // the query-string userId must not be re-applied by QueryBuilder.filter()
    const later = callsOf("find").map((c) => c.args[0]);
    expect(later.some((f) => f && "userId" in f && String(f.userId) !== RIDER)).toBe(false);
  });

  it("a driver only gets their own trips (driverId / unassign can't widen it)", async () => {
    await BookingServices.getTripHistoryFromDB(driver as any, {
      driverId: OTHER_DRIVER,
      unassign: "true",
    });
    expect(String(lastFilter().driverId)).toBe(DRIVER);
  });

  it("caps the page size", async () => {
    await BookingServices.getTripHistoryFromDB(admin as any, { limit: "1000000" });
    expect(callsOf("limit")[0].args[0]).toBeLessThanOrEqual(200);
  });

  it("rejects sort on hidden / internal fields", async () => {
    await BookingServices.getTripHistoryFromDB(rider as any, { sort: "internalPrivateNote" });
    expect(String(callsOf("sort").slice(-1)[0].args[0])).not.toMatch(/internalPrivateNote/);
  });
});

describe("trip history export — same scoping in the worker", () => {
  it("rider export job is pinned to the rider", async () => {
    await BookingServices.getTripHistoryInExcelFromDB(rider as any, { scopeUserId: OTHER_RIDER });
    const data = runExportJob.mock.calls[0][1];
    expect(data.query.scopeUserId).toBe(RIDER);
  });

  it("staff can't smuggle a scope key in either (stripped)", async () => {
    await BookingServices.getTripHistoryInExcelFromDB(admin as any, { scopeDriverId: DRIVER });
    expect(runExportJob.mock.calls[0][1].query).not.toHaveProperty("scopeDriverId");
  });

  it("worker applies the scope to the DB filter", async () => {
    await buildTripHistoryFile("USER", { scopeUserId: RIDER, sort: "internalPrivateNote" });
    expect(String(lastFilter().userId)).toBe(RIDER);
    expect(String(callsOf("sort").slice(-1)[0].args[0])).not.toMatch(/internalPrivateNote/);
  });
});

// =====================================================================
describe("GET /booking/scheduled", () => {
  it("a driver only sees their own schedule, and unassigned rows are filtered in the DB", async () => {
    await (BookingServices.getScheduledBookingsFromDB as any)({}, driver);
    expect(String(lastFilter().driverId)).toBe(DRIVER);
  });

  it("staff query skips unassigned bookings in MongoDB, not in Node", async () => {
    await (BookingServices.getScheduledBookingsFromDB as any)({}, admin);
    expect(lastFilter().driverId).toEqual({ $ne: null });
  });
});

describe("GET /booking/rider/:id", () => {
  it("malformed id is a 400 (was an uncaught BSONError → 500)", async () => {
    await expect(BookingServices.getSingleRiderBookingHistoryFromDB("xyz")).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

// =====================================================================
describe("POST /booking — rider mass assignment", () => {
  const body = () =>
    ({
      pickupLocation: [1, 1],
      dropOffLocation: [2, 2],
      mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d001",
      tripType: "one-way",
      tripReason: "Medical",
      passengerSeats: 1,
      serviceDate: "2099-01-01",
      appointmentTime: "11:00",
      pickupTime: "10:00",
    }) as any;

  it("can't book in another rider's name", async () => {
    await BookingServices.createBookingIntoDB(rider as any, { ...body(), userId: OTHER_RIDER });
    expect(String(bookingCreate.mock.calls[0][0].userId)).toBe(RIDER);
  });

  it("can't pick another funding source (county) or payer", async () => {
    await BookingServices.createBookingIntoDB(rider as any, {
      ...body(),
      countyId: FREE_COUNTY,
      payerSource: "64b7f0c2a1b2c3d4e5f6e001",
    });
    expect(assertRules.mock.calls[0][0].countyId).toBeUndefined();
    expect(getTripPrice.mock.calls[0][0].countyId).toBe(COUNTY);
    expect(String(bookingCreate.mock.calls[0][0].payerSource ?? "")).not.toBe(
      "64b7f0c2a1b2c3d4e5f6e001",
    );
  });

  it("can't use the admin override to skip program rules", async () => {
    await BookingServices.createBookingIntoDB(rider as any, {
      ...body(),
      adminOverride: true,
      adminOverrideReason: "trust me",
    });
    expect(assertRules.mock.calls[0][0].adminOverride).toBeFalsy();
  });

  it("server-owned audit fields are never taken from the body", async () => {
    await BookingServices.createBookingIntoDB(admin as any, {
      ...body(),
      noShowAt: "2020-01-01",
      noShowBy: OTHER_RIDER,
      cancelledBy: OTHER_RIDER,
      driverDropOffAt: "2020-01-01 10:00:00",
    });
    const saved = bookingCreate.mock.calls[0][0];
    for (const key of ["noShowAt", "noShowBy", "cancelledBy", "driverDropOffAt"]) {
      expect(saved).not.toHaveProperty(key);
    }
  });

  it("staff can still choose county and override", async () => {
    await BookingServices.createBookingIntoDB(admin as any, {
      ...body(),
      userId: OTHER_RIDER,
      countyId: COUNTY,
      adminOverride: true,
      adminOverrideReason: "approved by phone",
    });
    expect(assertRules.mock.calls[0][0]).toMatchObject({ countyId: COUNTY, adminOverride: true });
    expect(String(bookingCreate.mock.calls[0][0].userId)).toBe(OTHER_RIDER);
  });
});

// =====================================================================
describe("PATCH /booking/:id — rider / driver mass assignment & state rules", () => {
  const update = (payload: any, user: any) =>
    BookingServices.updateBookingInDB(BOOKING, payload, user);
  const written = () =>
    (findOneAndUpdate.mock.calls[0] ?? findByIdAndUpdate.mock.calls[0])?.[1] ?? {};

  it("rider can't switch funding source / trip details / staff notes", async () => {
    bookingDoc = makeDoc({ bookingStatus: "pending", driverId: undefined });
    await update(
      {
        bookingStatus: "cancelled",
        countyId: FREE_COUNTY,
        tripReason: "Other",
        internalPrivateNote: "vip",
        cancelledBy: OTHER_RIDER,
        isNoShow: true,
        serviceDate: "2099-02-02",
      },
      rider,
    );
    const w = written();
    for (const key of ["countyId", "tripReason", "internalPrivateNote", "isNoShow", "serviceDate"]) {
      expect(w).not.toHaveProperty(key);
    }
    expect(String(w.cancelledBy)).toBe(RIDER);
    expect(getTripPrice).not.toHaveBeenCalled();
  });

  it("rider can't cancel after pickup (to dodge the co-pay)", async () => {
    bookingDoc = makeDoc({ bookingStatus: "trip-completed" });
    await expect(update({ bookingStatus: "cancelled" }, rider)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it.each(["assigned", "confirmed", "trip-started", "trip-completed", "pending"])(
    "rider can't set status %s",
    async (status) => {
      await expect(update({ bookingStatus: status }, rider)).rejects.toMatchObject({
        statusCode: 403,
      });
    },
  );

  it.each(["cancelled", "completed", "pending", "assigned"])(
    "driver can't set status %s",
    async (status) => {
      await expect(update({ bookingStatus: status }, driver)).rejects.toMatchObject({
        statusCode: 403,
      });
    },
  );

  it("non-staff can't touch a closed trip", async () => {
    bookingDoc = makeDoc({ bookingStatus: "cancelled" });
    await expect(update({ bookingStatus: "trip-started" }, driver)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it("rider's driverId never reaches the duty lookup (no duty-status oracle)", async () => {
    bookingDoc = makeDoc({ bookingStatus: "pending" });
    await update({ bookingStatus: "cancelled", driverId: OTHER_DRIVER }, rider).catch(() => undefined);
    expect(isDriverOnDuty).not.toHaveBeenCalled();
  });

  it("driver app flow still works: arrived → started → dropped off", async () => {
    for (const status of ["in-progress", "confirmed", "trip-started", "trip-completed"]) {
      findOneAndUpdate.mockClear();
      findByIdAndUpdate.mockClear();
      await update({ bookingStatus: status }, driver);
      expect(written().bookingStatus).toBe(status);
      bookingDoc = makeDoc({ bookingStatus: status }); // what the DB now holds
    }
  });

  it("status change is conditional on the status we read (no lost update)", async () => {
    await update({ bookingStatus: "trip-started" }, driver);
    expect(findOneAndUpdate.mock.calls[0][0]).toEqual({ _id: BOOKING, bookingStatus: "assigned" });
  });

  it("a concurrent change returns 409 instead of overwriting it", async () => {
    findOneAndUpdate.mockResolvedValueOnce(null);
    await expect(update({ bookingStatus: "trip-started" }, driver)).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it("malformed id is a 400", async () => {
    await expect(
      BookingServices.updateBookingInDB("nope", { bookingStatus: "cancelled" } as any, admin as any),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("staff can still edit trip details", async () => {
    await update({ tripNote: "gate code 12", internalPrivateNote: "call first" }, admin);
    expect(written()).toMatchObject({ tripNote: "gate code 12", internalPrivateNote: "call first" });
  });
});

// =====================================================================
describe("presenter — staff-only note", () => {
  it.each(["USER", "DRIVER"])("%s never receives internalPrivateNote", (role) => {
    const out: any = presentBookingForViewer({ _id: "b", internalPrivateNote: "x", tripNote: "y" }, role);
    expect(out).not.toHaveProperty("internalPrivateNote");
    expect(out.tripNote).toBe("y");
  });

  it("staff keeps it", () => {
    const out: any = presentBookingForViewer({ internalPrivateNote: "x" }, "DISPATCHER");
    expect(out.internalPrivateNote).toBe("x");
  });
});
