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
  // Like a saved document: the stored fields with their _id.
  toObject: () => ({ _id: BOOKING, ...doc }),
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
    updateMany: jest.fn(async () => ({})),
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
/** Assignable-driver lookup: by default every driver id is eligible. */
const userFindOne = jest.fn((f: any) => makeQuery({ _id: f?._id }, "User.findOne."));
jest.mock("../../src/app/modules/user", () => ({
  User: {
    find: (...a: any[]) => userFind(...a),
    findOne: (f: any) => userFindOne(f),
    findById: (id: string) =>
      makeQuery({ _id: id, role: id === RIDER ? "USER" : id === DRIVER ? "DRIVER" : "SUPER_ADMIN" }),
  },
}));
const isDriverOnDuty = jest.fn(async () => true);
jest.mock("../../src/app/modules/driverduty", () => ({
  isDriverOnDuty: (...a: any[]) => (isDriverOnDuty as any)(...a),
}));
const expiredDocumentDutyBlock = jest.fn(async (..._a: any[]): Promise<string | null> => null);
jest.mock("../../src/app/modules/driverDocuments", () => ({
  expiredDocumentDutyBlock: (...a: any[]) => expiredDocumentDutyBlock(...a),
}));
// QA 2026-12-22: assigning reads the driver's vehicle (none here).
jest.mock("../../src/app/modules/vehicleassign", () => ({
  VehicleAssign: { findOne: () => makeQuery(null) },
}));
let mockCounty: any = null;
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: { findById: () => makeQuery(mockCounty) },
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
  // Round trip: two legs (outbound 6 + 1 co-pay, return 4 + 1 co-pay).
  legs: [
    { leg: "outbound", zone: "inside", billingMileage: 2, straightLineMileage: 2, calculatedRouteMileage: 2, billingMileageSource: "calculated_route", fundingSourceCharge: 6, passengerCoPay: 1 },
    { leg: "return", zone: "inside", billingMileage: 1, straightLineMileage: 1, calculatedRouteMileage: 1, billingMileageSource: "calculated_route", fundingSourceCharge: 4, passengerCoPay: 1 },
  ],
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
const recordAddresses = jest.fn(async (..._a: any[]) => 1);
jest.mock("../../src/app/modules/recentAddress", () => ({
  RecentAddressServices: { recordAddresses: (...a: any[]) => recordAddresses(...a) },
}));
// Dashboard "Recent Activity" writes to MongoDB: without this mock driver
// status updates waited on a real connection and timed out.
jest.mock("../../src/app/modules/tripActivity", () => ({
  TripActivityServices: { recordTripActivity: jest.fn(async () => undefined) },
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
    bookingDoc = makeDoc({ bookingStatus: "confirmed" });
    await update({ bookingStatus: "trip-started" }, driver);
    expect(findOneAndUpdate.mock.calls[0][0]).toEqual({ _id: BOOKING, bookingStatus: "confirmed" });
  });

  it("a concurrent change returns 409 instead of overwriting it", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed" });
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

// =====================================================================
// Client 2026-12-14: an edit must not turn a booking into a trip the funding
// source forbids (e.g. Personal + outside dropoff). PATCH re-runs the rules
// when a rule input changes; trip limits leave this booking out; minimum
// booking notice is not re-checked on edits.
describe("PATCH /booking/:id — funding source rules re-checked on edit", () => {
  const HOME: [number, number] = [-77.59, 37.42];
  const AWAY: [number, number] = [-77.0, 38.9];
  const trip = (over: any = {}) =>
    makeDoc({
      bookingStatus: "approved",
      tripReason: "Medical",
      pickupLocation: HOME,
      dropOffLocation: [-77.6, 37.43],
      countyId: COUNTY,
      passengerSeats: 1,
      ...over,
    });
  const update = (payload: any, user: any = admin) =>
    BookingServices.updateBookingInDB(BOOKING, payload, user);

  it("changing the trip reason re-checks with the merged booking", async () => {
    bookingDoc = trip();
    await update({ tripReason: "Personal" });
    expect(assertRules).toHaveBeenCalledTimes(1);
    expect(assertRules.mock.calls[0][0]).toMatchObject({
      tripReason: "Personal",
      pickup: HOME,
      dropoff: [-77.6, 37.43],
      countyId: COUNTY,
      userId: RIDER,
      serviceDate: "2099-01-01",
      excludeBookingId: BOOKING,
    });
  });

  it("minimum booking notice is not applied to edits (no pickupTime sent)", async () => {
    bookingDoc = trip();
    await update({ tripReason: "Personal" });
    expect(assertRules.mock.calls[0][0].pickupTime).toBeUndefined();
  });

  it("moving the dropoff outside re-checks with the new dropoff", async () => {
    bookingDoc = trip({ tripReason: "Personal" });
    await update({ dropOffLocation: AWAY });
    expect(assertRules.mock.calls[0][0]).toMatchObject({ tripReason: "Personal", dropoff: AWAY });
  });

  it("a blocked edit is rejected and nothing is written", async () => {
    bookingDoc = trip();
    assertRules.mockRejectedValueOnce(
      Object.assign(new Error("Booking not permitted. Personal trips outside Chesterfield are not allowed under this Funding Source policy."), { statusCode: 400 }),
    );
    await expect(update({ tripReason: "Personal", dropOffLocation: AWAY })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/^Booking not permitted\. Personal trips outside/),
    });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(findByIdAndUpdate).not.toHaveBeenCalled();
    expect(getTripPrice).not.toHaveBeenCalled();
  });

  it.each([
    ["stopAddress", [-77.61, 37.44]],
    ["pickupLocation", [-77.62, 37.45]],
    ["serviceDate", "2099-01-02"],
    ["passengerSeats", 2],
    ["countyId", FREE_COUNTY],
  ])("changing %s re-checks", async (key, value) => {
    bookingDoc = trip();
    await update({ [key]: value });
    expect(assertRules).toHaveBeenCalledTimes(1);
  });

  it("sending the same values again (full form save) does not re-check", async () => {
    bookingDoc = trip();
    await update({
      tripReason: "Medical",
      pickupLocation: HOME,
      dropOffLocation: [-77.6, 37.43],
      countyId: COUNTY,
      passengerSeats: 1,
      serviceDate: "2099-01-01",
      internalPrivateNote: "call before",
    });
    expect(assertRules).not.toHaveBeenCalled();
  });

  it("countyId stored as ObjectId equals the same id sent as a string", async () => {
    const { Types } = jest.requireActual("mongoose");
    bookingDoc = trip({ countyId: new Types.ObjectId(COUNTY) });
    await update({ countyId: COUNTY });
    expect(assertRules).not.toHaveBeenCalled();
  });

  it("status-only changes (driver flow, cancel) never re-check", async () => {
    bookingDoc = trip({ bookingStatus: "in-progress", tripReason: "Personal", dropOffLocation: AWAY });
    await update({ bookingStatus: "confirmed" }, driver);
    await update({ bookingStatus: "cancelled" }, admin);
    expect(assertRules).not.toHaveBeenCalled();
  });

  it("a rider cannot sneak a reason change past the check (field is stripped)", async () => {
    bookingDoc = trip({ bookingStatus: "pending", driverId: undefined });
    await update({ bookingStatus: "cancelled", tripReason: "Personal", dropOffLocation: AWAY }, rider);
    expect(assertRules).not.toHaveBeenCalled();
    const w = (findOneAndUpdate.mock.calls[0] ?? findByIdAndUpdate.mock.calls[0])?.[1] ?? {};
    expect(w).not.toHaveProperty("tripReason");
    expect(w).not.toHaveProperty("dropOffLocation");
  });

  it("staff override is passed through; a rider's is not", async () => {
    bookingDoc = trip();
    await update({ tripReason: "Personal", adminOverride: true, adminOverrideReason: "approved by county" });
    expect(assertRules.mock.calls[0][0]).toMatchObject({
      adminOverride: true,
      adminOverrideReason: "approved by county",
    });
  });
});

// =====================================================================
// Client request 2026-12-14: every booking reaches dispatch, the rider is
// told, and only approved active drivers can be given a trip.
describe("POST /booking — notifications", () => {
  const helper = jest.requireMock("../../src/helpers/notificationsHelper");
  const body = (over: any = {}) =>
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
      ...over,
    }) as any;
  const staffEvents = () => helper.notifyStaff.mock.calls.map((c: any[]) => c[0].event);

  // QA-14 one pipeline (HLD 2026-12-22 §3B): the booking is announced by
  // Notification Management only (rider, dispatch, driver), one notice each.
  const notifyMock = () => jest.requireMock("../../src/app/modules/notify").notify as jest.Mock;
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  };
  const notified = () => notifyMock().mock.calls.map((c: any[]) => c[0]);
  const notifyCall = (key: string) => notifyMock().mock.calls.find((c: any[]) => c[0] === key)?.[1];

  it("a rider's booking: request + waiting for approval from Notification Management, no older notices", async () => {
    await BookingServices.createBookingIntoDB(rider as any, body());
    await settle();
    expect(staffEvents()).toEqual([]);
    expect(helper.sendNotifications.mock.calls.filter((c: any[]) => c[0].event === "booking.confirmed")).toHaveLength(0);
    expect(notified()).toEqual(["trip.requested", "trip.pending_review"]);
    // One app / dashboard notice: "waiting for approval"; the request adds only its email.
    expect(notifyCall("trip.requested")).toMatchObject({ channels: ["email"], excludeUserIds: [], causedBy: RIDER });
    expect(notifyCall("trip.pending_review").channels).toBeUndefined();
    expect(String(notifyCall("trip.pending_review").booking._id)).toBe(BOOKING);
  });

  it("a dispatcher's booking for a rider: one request notice, the dispatcher is who did it (excluded)", async () => {
    const dispatcher = { id: "64b7f0c2a1b2c3d4e5f6a002", role: "DISPATCHER" };
    await BookingServices.createBookingIntoDB(dispatcher as any, body({ userId: OTHER_RIDER }));
    await settle();
    expect(staffEvents()).toEqual([]);
    // QA 12/22 E: staff see the request; the rider is told it is confirmed.
    expect(notified()).toEqual(["trip.requested", "trip.approved"]);
    expect(notifyCall("trip.requested")).toMatchObject({ actorId: dispatcher.id, only: ["dispatch", "admin"] });
    expect(notifyCall("trip.requested").channels).toBeUndefined();
    expect(notifyCall("trip.approved")).toMatchObject({ actorId: dispatcher.id, only: ["rider"], channels: ["email", "push"] });
    expect(helper.sendNotifications).not.toHaveBeenCalled();
  });

  it("a round trip without a return time also raises a will-call notice", async () => {
    await BookingServices.createBookingIntoDB(rider as any, body({ tripType: "round-trip" }));
    expect(staffEvents()).toEqual(["booking.will_call"]);
    // The will-call notice opens the return leg itself.
    const returnLeg = bookingCreate.mock.calls.map((c: any[]) => c[0]).find((d: any) => d.legRole === "return");
    expect(helper.notifyStaff.mock.calls[0][0]).toMatchObject({
      entityType: "booking",
      entityId: String(returnLeg._id),
    });
  });

  it("a round trip with a return time is not a will-call", async () => {
    await BookingServices.createBookingIntoDB(
      rider as any,
      body({ tripType: "round-trip", returnTime: "16:00" }),
    );
    expect(staffEvents()).toEqual([]);
  });

  it("a failing dispatch notice never fails the booking", async () => {
    helper.notifyStaff.mockRejectedValueOnce(new Error("db down"));
    await expect(
      BookingServices.createBookingIntoDB(rider as any, body()),
    ).resolves.toBeTruthy();
    expect(bookingCreate).toHaveBeenCalledTimes(1);
  });

  it("a blocked booking (funding source rule) notifies nobody", async () => {
    const ApiError = jest.requireActual("../../src/errors/ApiErrors").default;
    assertRules.mockRejectedValueOnce(new ApiError(400, "Booking not permitted."));
    await expect(
      BookingServices.createBookingIntoDB(rider as any, body({ tripReason: "Personal" })),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(helper.notifyStaff).not.toHaveBeenCalled();
    expect(helper.sendNotifications).not.toHaveBeenCalled();
  });
});

describe("driver assignment eligibility", () => {
  const body = (over: any = {}) =>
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
      userId: RIDER,
      ...over,
    }) as any;
  const notEligible = () => userFindOne.mockReturnValueOnce(makeQuery(null));

  it("the eligibility lookup asks for an approved, verified, not banned DRIVER", async () => {
    await BookingServices.createBookingIntoDB(admin as any, body({ driverId: DRIVER, assignOverrideReason: "x" }));
    expect(userFindOne.mock.calls[0][0]).toEqual({
      _id: DRIVER,
      role: "DRIVER",
      applicationStatus: "approved",
      isAdminVerifiedDriver: true,
      isBanned: { $ne: true },
    });
    expect(bookingCreate.mock.calls[0][0].bookingStatus).toBe("assigned");
  });

  it("staff can't book with a pending / rejected / banned driver (400, nothing saved)", async () => {
    notEligible();
    await expect(
      BookingServices.createBookingIntoDB(admin as any, body({ driverId: OTHER_DRIVER })),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(bookingCreate).not.toHaveBeenCalled();
  });

  it("a malformed driver id is a 400 without a lookup", async () => {
    await expect(
      BookingServices.createBookingIntoDB(admin as any, body({ driverId: "nope" })),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(userFindOne).not.toHaveBeenCalled();
  });

  it("a rider's driverId is dropped, never looked up", async () => {
    await BookingServices.createBookingIntoDB(rider as any, body({ driverId: OTHER_DRIVER }));
    expect(userFindOne).not.toHaveBeenCalled();
    expect(bookingCreate.mock.calls[0][0].driverId).toBeUndefined();
  });

  it("PATCH: re-assigning to an ineligible driver is a 400 and nothing is written", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed", driverId: undefined });
    notEligible();
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { driverId: OTHER_DRIVER } as any, admin),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(findByIdAndUpdate).not.toHaveBeenCalled();
    expect(isDriverOnDuty).not.toHaveBeenCalled();
  });

  // QA 2026-12-19: dispatch may plan a future trip for an off-duty driver.
  it("PATCH: an off-duty driver can be assigned to a later trip", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed", driverId: undefined });
    isDriverOnDuty.mockResolvedValueOnce(false);
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { driverId: OTHER_DRIVER, assignOverrideReason: "only driver nearby" } as any, admin),
    ).resolves.toBeTruthy();
  });

  it("PATCH: off duty + pickup in under 2 hours is refused", async () => {
    const soon = new Date(Date.now() + 30 * 60_000);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(soon);
    const hm = new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(soon);
    bookingDoc = makeDoc({ bookingStatus: "confirmed", driverId: undefined, serviceDate: day, pickupTime: hm });
    isDriverOnDuty.mockResolvedValueOnce(false);
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { driverId: OTHER_DRIVER } as any, admin),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/less than 2 hours/) });
  });

  it("PATCH: off duty with an expired required document is refused", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed", driverId: undefined });
    isDriverOnDuty.mockResolvedValueOnce(false);
    expiredDocumentDutyBlock.mockResolvedValueOnce("Your License has expired.");
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { driverId: OTHER_DRIVER } as any, admin),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/expired required document/) });
  });
});

describe("PATCH /booking/:id — who is told", () => {
  const helper = jest.requireMock("../../src/helpers/notificationsHelper");
  const update = (payload: any, user: any) =>
    BookingServices.updateBookingInDB(BOOKING, payload, user);

  it("a rider cancelling tells dispatch once, through Notification Management", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed" });
    await update({ bookingStatus: "cancelled" }, rider);
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    const notifyMock = jest.requireMock("../../src/app/modules/notify").notify as jest.Mock;
    const cancelled = notifyMock.mock.calls.filter((c: any[]) => c[0] === "trip.cancelled_by_rider");
    expect(cancelled).toHaveLength(1);
    expect(String(cancelled[0][1].booking._id)).toBe(BOOKING);
    // Not also the older staff notice.
    const legacy = helper.notifyStaff.mock.calls.filter((c: any[]) => c[0].event === "booking.cancelled");
    expect(legacy).toHaveLength(0);
  });

  // QA-08: the push goes out from emitBookingStatus (one place, every
  // status); here it must be called with a driver copy and the rider as actor.
  const emitted = () => jest.requireMock("../../src/app/modules/booking/booking.events").emitBookingStatus.mock.calls;
  it("a rider cancelling also tells (and pushes) the assigned driver", async () => {
    bookingDoc = makeDoc({ bookingStatus: "assigned" });
    await update({ bookingStatus: "cancelled" }, rider);
    const call = emitted().slice(-1)[0];
    expect(String(call[0].driverId)).toBe(DRIVER);
    expect(call[1].driver).toMatchObject({ title: expect.any(String) });
    expect(call[2]).toBe(String(rider.id));
    // No separate push from here any more (it would be a duplicate).
    expect(helper.sendPushNotification).not.toHaveBeenCalled();
  });

  it("staff cancelling does not notify dispatch about itself", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed" });
    await update({ bookingStatus: "cancelled" }, admin);
    const events = helper.notifyStaff.mock.calls.map((c: any[]) => c[0].event);
    expect(events).not.toContain("booking.cancelled");
  });

  it("staff changing trip details tells (and pushes) the assigned driver", async () => {
    bookingDoc = makeDoc({ bookingStatus: "assigned" });
    await update({ pickupTime: "09:30" }, admin);
    const call = emitted().slice(-1)[0];
    expect(String(call[0].driverId)).toBe(DRIVER);
    expect(call[1].driver).toMatchObject({ title: expect.any(String) });
  });

  it("a driver's own status update does not push the driver", async () => {
    bookingDoc = makeDoc({ bookingStatus: "assigned" });
    await update({ bookingStatus: "in-progress" }, driver).catch(() => undefined);
    const pushedTo = helper.sendPushNotification.mock.calls.map((c: any[]) => String(c[0].userIds));
    expect(pushedTo).not.toContain(DRIVER);
  });
});

describe("POST /booking — recent addresses", () => {
  const body = (over: any = {}) =>
    ({
      pickupLocation: [-77.59, 37.42],
      dropOffLocation: [-77.43, 37.54],
      mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d001",
      tripType: "one-way",
      tripReason: "Medical",
      passengerSeats: 1,
      serviceDate: "2099-01-01",
      appointmentTime: "11:00",
      pickupTime: "10:00",
      pickupAddress: "9 Oak Rd, Chester",
      dropOffAddress: "VCU Clinic",
      ...over,
    }) as any;

  it("a rider's booking saves the address text and remembers it for the rider", async () => {
    await BookingServices.createBookingIntoDB(rider as any, body({ stopAddress: [-77.5, 37.5], stopAddressText: "Pharmacy" }));
    expect(bookingCreate.mock.calls[0][0]).toMatchObject({
      pickupAddress: "9 Oak Rd, Chester",
      dropOffAddress: "VCU Clinic",
      stopAddressText: "Pharmacy",
    });
    expect(recordAddresses).toHaveBeenCalledTimes(1);
    const [owner, uses] = recordAddresses.mock.calls[0];
    expect(String(owner)).toBe(RIDER);
    expect(uses).toEqual([
      { address: "9 Oak Rd, Chester", location: [-77.59, 37.42] },
      { address: "Pharmacy", location: [-77.5, 37.5] },
      { address: "VCU Clinic", location: [-77.43, 37.54] },
    ]);
  });

  it("staff booking for a passenger: remembered under the passenger, not the dispatcher", async () => {
    await BookingServices.createBookingIntoDB(admin as any, body({ userId: OTHER_RIDER }));
    expect(String(recordAddresses.mock.calls[0][0])).toBe(OTHER_RIDER);
  });

  it("a rider can't file addresses under another rider", async () => {
    await BookingServices.createBookingIntoDB(rider as any, body({ userId: OTHER_RIDER }));
    expect(String(recordAddresses.mock.calls[0][0])).toBe(RIDER);
  });

  it("a blocked booking remembers nothing", async () => {
    const ApiError = jest.requireActual("../../src/errors/ApiErrors").default;
    assertRules.mockRejectedValueOnce(new ApiError(400, "Booking not permitted."));
    await expect(BookingServices.createBookingIntoDB(rider as any, body())).rejects.toBeTruthy();
    expect(recordAddresses).not.toHaveBeenCalled();
  });
});

// QA-04 / item 8: an override is kept on the trip as an audit record.
describe("rule override audit", () => {
  const Booking = jest.requireMock("../../src/app/modules/booking/booking.model").Booking;

  it("create with an accepted override saves who / role / reason / broken rules", async () => {
    assertRules.mockResolvedValueOnce({
      county: { _id: COUNTY, payersId: null },
      zone: "outside",
      violations: ["Booking not permitted. Personal trips outside Chesterfield County are not allowed under this Funding Source policy."],
      overridden: true,
    } as any);
    await BookingServices.createBookingIntoDB(admin as any, {
      pickupLocation: [-77.59, 37.42],
      dropOffLocation: [-77.0, 38.9],
      mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d001",
      tripType: "one-way",
      passengerSeats: 1,
      serviceDate: "2099-01-01",
      appointmentTime: "11:00",
      pickupTime: "10:00",
      tripReason: "Personal",
      userId: OTHER_RIDER,
      adminOverride: true,
      adminOverrideReason: " approved by county ",
    } as any);
    const saved = bookingCreate.mock.calls[0][0];
    expect(saved.ruleOverrides).toHaveLength(1);
    expect(saved.ruleOverrides[0]).toMatchObject({
      action: "create",
      reason: "approved by county",
      violations: [expect.stringMatching(/^Booking not permitted/)],
    });
    expect(String(saved.ruleOverrides[0].by)).toBe(String(admin.id));
    expect(saved.ruleOverrides[0].at).toBeInstanceOf(Date);
  });

  it("no override → no audit entry; a client cannot send its own", async () => {
    await BookingServices.createBookingIntoDB(admin as any, {
      pickupLocation: [-77.59, 37.42],
      dropOffLocation: [-77.6, 37.43],
      mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d001",
      tripType: "one-way",
      passengerSeats: 1,
      serviceDate: "2099-01-01",
      appointmentTime: "11:00",
      pickupTime: "10:00",
      tripReason: "Medical",
      userId: OTHER_RIDER,
      ruleOverrides: [{ action: "create", reason: "fake" }],
    } as any);
    expect(bookingCreate.mock.calls[0][0].ruleOverrides).toBeUndefined();
  });

  it("edit with an accepted override pushes an 'edit' audit entry", async () => {
    bookingDoc = makeDoc({ bookingStatus: "approved", tripReason: "Medical", countyId: COUNTY });
    assertRules.mockResolvedValueOnce({
      county: { _id: COUNTY, payersId: null },
      zone: "outside",
      violations: ["rule broken"],
      overridden: true,
    } as any);
    Booking.updateOne.mockClear();
    await BookingServices.updateBookingInDB(
      BOOKING,
      { tripReason: "Personal", adminOverride: true, adminOverrideReason: "ok by county" } as any,
      admin,
    );
    const push = Booking.updateOne.mock.calls.find((c: any[]) => c[1]?.$push?.ruleOverrides);
    expect(push?.[1].$push.ruleOverrides).toMatchObject({
      action: "edit",
      reason: "ok by county",
      violations: ["rule broken"],
    });
  });
});

describe("approve re-checks the contract", () => {
  it("approving a pending booking runs the rules (blocked = not approved)", async () => {
    bookingDoc = makeDoc({ isApproved: "pending", tripReason: "Medical", countyId: COUNTY });
    assertRules.mockClear();
    assertRules.mockRejectedValueOnce(new Error("Authorization ID is suspended"));
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { isApproved: "approved", bookingStatus: "confirmed" } as any, admin),
    ).rejects.toThrow(/suspended/);
    expect(assertRules).toHaveBeenCalledTimes(1);
  });

  it("a change on an already approved booking does not re-run them", async () => {
    bookingDoc = makeDoc({ isApproved: "approved", tripReason: "Medical", countyId: COUNTY });
    assertRules.mockClear();
    await BookingServices.updateBookingInDB(BOOKING, { isApproved: "approved" } as any, admin).catch(() => undefined);
    expect(assertRules).not.toHaveBeenCalled();
  });
});

describe("trip audit trail (QA-07)", () => {
  const Booking = jest.requireMock("../../src/app/modules/booking/booking.model").Booking;
  const body = {
    pickupLocation: [-77.59, 37.42],
    dropOffLocation: [-77.6, 37.43],
    mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d001",
    tripType: "one-way",
    passengerSeats: 1,
    serviceDate: "2099-01-01",
    appointmentTime: "11:00",
    pickupTime: "10:00",
    tripReason: "Medical",
  };

  it("a rider's booking is recorded as Customer App, from the server not the body", async () => {
    bookingCreate.mockClear();
    await BookingServices.createBookingIntoDB(rider as any, {
      ...body,
      bookingChannel: "dispatcher_portal",
      auditTrail: [{ action: "fake", summary: "fake" }],
    } as any);
    const saved = bookingCreate.mock.calls[0][0];
    expect(saved.bookingChannel).toBe("customer_app");
    expect(saved.auditTrail).toHaveLength(1);
    expect(saved.auditTrail[0]).toMatchObject({
      action: "submitted",
      channel: "customer_app",
      role: "USER",
      summary: "Trip submitted via Customer App",
    });
    expect(saved.auditTrail[0].at).toBeInstanceOf(Date);
  });

  it("an admin's booking is recorded as Admin Dashboard", async () => {
    bookingCreate.mockClear();
    await BookingServices.createBookingIntoDB(admin as any, { ...body, userId: OTHER_RIDER } as any);
    expect(bookingCreate.mock.calls[0][0].bookingChannel).toBe("admin_dashboard");
  });

  it("approving adds an entry by the dispatcher; the client's trail and channel are dropped", async () => {
    bookingDoc = makeDoc({ isApproved: "pending", bookingStatus: "pending", tripReason: "Medical", countyId: COUNTY, bookingChannel: "customer_app" });
    Booking.updateMany.mockClear();
    findOneAndUpdate.mockClear();
    findByIdAndUpdate.mockClear();
    const dispatcher = { id: "64b7f0c2a1b2c3d4e5f6a0d1", role: "DISPATCHER" };
    await BookingServices.updateBookingInDB(
      BOOKING,
      { isApproved: "approved", bookingStatus: "confirmed", auditTrail: [], bookingChannel: "website" } as any,
      dispatcher as any,
    ).catch(() => undefined);
    const write = (findOneAndUpdate.mock.calls[0] ?? findByIdAndUpdate.mock.calls[0])?.[1] ?? {};
    const flat = JSON.stringify(write);
    expect(flat).not.toContain("website");
    expect(flat).not.toContain("auditTrail");
    const push = Booking.updateMany.mock.calls.find((c: any[]) => c[1]?.$push?.auditTrail);
    expect(push?.[1].$push.auditTrail).toMatchObject({
      action: "approved",
      channel: "dispatcher_portal",
      role: "DISPATCHER",
    });
  });
});

describe("driver trip sequence (QA-16)", () => {
  const Booking = jest.requireMock("../../src/app/modules/booking/booking.model").Booking;
  const PICKUP = [-77.59, 37.42];
  const DROP = [-77.4, 37.55];
  const at = (s: string, over: any = {}) => {
    bookingDoc = makeDoc({ bookingStatus: s, pickupLocation: PICKUP, dropOffLocation: DROP, ...over });
  };
  const gps = (lng: number, lat: number, ageMs = 0) => ({ lat, lng, at: new Date(Date.now() - ageMs) });

  it("Arrived -> Drop off right away is refused, nothing written", async () => {
    at("confirmed");
    findOneAndUpdate.mockClear();
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { bookingStatus: "trip-completed" } as any, driver as any),
    ).rejects.toMatchObject({ statusCode: 403, message: expect.stringMatching(/next step is "Passenger picked up"/) });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["assigned", "confirmed"],
    ["assigned", "trip-started"],
    ["in-progress", "trip-started"],
    ["in-progress", "trip-completed"],
    ["assigned", "trip-completed"],
  ])("skipping %s -> %s is refused", async (from, to) => {
    at(from);
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { bookingStatus: to } as any, driver as any),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("a repeated tap of the current step changes and sends nothing", async () => {
    at("confirmed");
    findOneAndUpdate.mockClear();
    const res: any = await BookingServices.updateBookingInDB(BOOKING, { bookingStatus: "confirmed" } as any, driver as any);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(res.bookingStatus).toBe("confirmed");
  });

  it("Drop off with fresh GPS far from the drop-off is refused", async () => {
    at("trip-started", { driverLastLocation: gps(PICKUP[0], PICKUP[1]) });
    findOneAndUpdate.mockClear();
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { bookingStatus: "trip-completed" } as any, driver as any),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/from the drop-off/) });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("Drop off with fresh GPS at the drop-off goes through", async () => {
    at("trip-started", { driverLastLocation: gps(DROP[0] + 0.001, DROP[1]) });
    findOneAndUpdate.mockClear();
    await BookingServices.updateBookingInDB(BOOKING, { bookingStatus: "trip-completed" } as any, driver as any);
    expect(findOneAndUpdate).toHaveBeenCalled();
  });

  it("Arrived with stale GPS is allowed but flagged for review", async () => {
    at("in-progress", { driverLastLocation: gps(DROP[0], DROP[1], 10 * 60 * 1000) });
    Booking.updateMany.mockClear();
    await BookingServices.updateBookingInDB(BOOKING, { bookingStatus: "confirmed" } as any, driver as any);
    const flags = Booking.updateMany.mock.calls.filter((c: any[]) => c[1]?.$push?.auditTrail?.action === "review_flag");
    expect(flags).toHaveLength(1);
    expect(flags[0][1].$push.auditTrail.summary).toMatch(/without recent GPS/);
  });

  it("staff can still correct the status out of order (audited)", async () => {
    at("confirmed");
    findOneAndUpdate.mockClear();
    await BookingServices.updateBookingInDB(BOOKING, { bookingStatus: "trip-completed" } as any, admin as any);
    expect(findOneAndUpdate).toHaveBeenCalled();
  });
});

describe("round trip = two linked trips (QA-09/10/11/12)", () => {
  const Booking = jest.requireMock("../../src/app/modules/booking/booking.model").Booking;
  const base = {
    pickupLocation: [-77.59, 37.42],
    dropOffLocation: [-77.4, 37.55],
    pickupAddress: "Johnston Willis Hospital",
    dropOffAddress: "7201 Stafford Park Dr",
    mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d001",
    tripType: "round-trip",
    passengerSeats: 1,
    serviceDate: "2099-01-01",
    appointmentTime: "20:00",
    pickupTime: "19:30",
    tripReason: "Medical",
  };
  const legs = () => {
    const docs = bookingCreate.mock.calls.map((c: any[]) => c[0]);
    return { out: docs.find((d: any) => d.legRole === "outbound"), ret: docs.find((d: any) => d.legRole === "return") };
  };
  beforeEach(() => bookingCreate.mockClear());

  it("creates an outbound and a reversed return trip, linked, each with its own fare", async () => {
    const res: any = await BookingServices.createBookingIntoDB(rider as any, { ...base, returnTime: "21:00" } as any);
    const { out, ret } = legs();
    expect(bookingCreate).toHaveBeenCalledTimes(2);
    expect(String(out._id)).not.toBe(String(ret._id));
    expect(out.reservationId).toBeTruthy();
    expect(ret.reservationId).toBe(out.reservationId);
    expect(String(out.linkedLegId)).toBe(String(ret._id));
    expect(String(ret.linkedLegId)).toBe(String(out._id));
    expect(ret.pickupLocation).toEqual(base.dropOffLocation);
    expect(ret.dropOffLocation).toEqual(base.pickupLocation);
    expect(ret.pickupAddress).toBe(base.dropOffAddress);
    expect(ret.pickupTime).toBe("21:00");
    expect(ret.willCall).toBe(false);
    expect([out.organizationContribution, out.passengerCoPay]).toEqual([6, 1]);
    expect([ret.organizationContribution, ret.passengerCoPay]).toEqual([4, 1]);
    expect(ret.billingMileage).toBe(1);
    expect(res.returnLeg).toBeDefined();
  });

  it("no return time = Will Call leg: awaiting, no driver, WILL CALL time", async () => {
    await BookingServices.createBookingIntoDB(admin as any, { ...base, userId: OTHER_RIDER, driverId: DRIVER, assignOverrideReason: "x" } as any);
    const { out, ret } = legs();
    expect([out.auditTrail.length, ret.auditTrail.length]).toEqual([2, 1]);
    expect(ret).toMatchObject({ willCall: true, willCallStatus: "awaiting", pickupTime: "WILL CALL" });
    expect(ret.driverId).toBeUndefined();
    expect(ret.bookingStatus).toBe("confirmed");
    expect(String(out.driverId)).toBe(DRIVER);
  });

  it("10 PM appointment, 8 AM return the next day is allowed (full date + time)", async () => {
    await BookingServices.createBookingIntoDB(
      rider as any,
      { ...base, appointmentTime: "22:00", pickupTime: "21:30", returnDate: "2099-01-02", returnTime: "08:00" } as any,
    );
    expect(legs().ret.serviceDate).toBe("2099-01-02");
  });

  it("same-day return before appointment + gap is refused with the Funding Source's minutes", async () => {
    await expect(
      BookingServices.createBookingIntoDB(rider as any, { ...base, returnTime: "20:15" } as any),
    ).rejects.toMatchObject({ message: "Return pickup must be at least 30 minutes after the appointment time." });
    expect(bookingCreate).not.toHaveBeenCalled();
  });

  it("if the return can't be saved, the outbound is removed too", async () => {
    bookingCreate.mockImplementationOnce(async (doc: any) => ({ ...doc, toObject: () => doc }));
    bookingCreate.mockRejectedValueOnce(new Error("db down"));
    Booking.deleteMany.mockClear();
    await expect(
      BookingServices.createBookingIntoDB(rider as any, { ...base, returnTime: "21:00" } as any),
    ).rejects.toThrow("db down");
    expect(Booking.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("the round trip counts as two trips in the limits", async () => {
    assertRules.mockClear();
    await BookingServices.createBookingIntoDB(rider as any, { ...base, returnDate: "2099-01-03", returnTime: "08:00" } as any);
    expect(assertRules.mock.calls[0][0].extraTripDates).toEqual(["2099-01-03"]);
  });
});

describe("Will Call activation (QA-10)", () => {
  const willCallLeg = (over: any = {}) =>
    makeDoc({
      legRole: "return",
      willCall: true,
      willCallStatus: "awaiting",
      bookingStatus: "confirmed",
      isApproved: "approved",
      driverId: undefined,
      pickupTime: "WILL CALL",
      appointmentTime: "WILL CALL",
      ...over,
    });

  it("can't get a driver before it is activated", async () => {
    bookingDoc = willCallLeg();
    await expect(
      BookingServices.updateBookingInDB(BOOKING, { driverId: DRIVER } as any, admin as any),
    ).rejects.toMatchObject({ message: expect.stringMatching(/isn't active yet/) });
  });

  it("dispatch activates it by setting a pickup time (and may assign in the same step)", async () => {
    bookingDoc = willCallLeg();
    findOneAndUpdate.mockClear();
    findByIdAndUpdate.mockClear();
    await BookingServices.updateBookingInDB(BOOKING, { pickupTime: "15:30", driverId: DRIVER, assignOverrideReason: "only driver nearby" } as any, admin as any);
    const w = (findOneAndUpdate.mock.calls[0] ?? findByIdAndUpdate.mock.calls[0])?.[1] ?? {};
    const flat = { ...w, ...(w.$set ?? {}) };
    expect(flat.willCallStatus).toBe("activated");
    expect(flat.appointmentTime).toBe("15:30");
  });

  it("a client can't flip the Will Call state or the leg link itself", async () => {
    bookingDoc = willCallLeg();
    findOneAndUpdate.mockClear();
    findByIdAndUpdate.mockClear();
    await BookingServices.updateBookingInDB(
      BOOKING,
      { willCallStatus: "activated", legRole: "outbound", tripNote: "x" } as any,
      admin as any,
    ).catch(() => undefined);
    const w = JSON.stringify((findOneAndUpdate.mock.calls[0] ?? findByIdAndUpdate.mock.calls[0])?.[1] ?? {});
    expect(w).not.toContain("activated");
    expect(w).not.toContain("outbound");
  });
});

// QA 2026-12-19: the cancel dialog shows the same fee the cancel then charges.
describe("cancel preview", () => {
  const FEES = {
    freeCancellationWindowHours: 2,
    lateCancellationPassenger: 10,
    lateCancellationFundingSource: 25,
    noShowPassenger: 15,
    noShowFundingSource: 30,
  };
  afterEach(() => {
    mockCounty = null;
  });

  it("late cancel: preview and the cancel agree; the quote is kept", async () => {
    const soon = new Date(Date.now() + 30 * 60_000);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(soon);
    const hm = new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(soon);
    mockCounty = { cancellationNoShow: FEES, timezone: "America/New_York" };
    bookingDoc = makeDoc({
      bookingStatus: "confirmed", serviceDate: day, pickupTime: hm, countyId: COUNTY,
      totalPrice: 47.38, passengerCoPay: 10, organizationContribution: 37.38,
    });
    const preview = await BookingServices.getCancelPreviewFromDB(BOOKING, admin as any);
    expect(preview.cancel).toMatchObject({ freeCancel: false, passengerCoPay: 10, organizationContribution: 25, totalPrice: 35 });
    expect(preview.noShow).toMatchObject({ passengerCoPay: 15, organizationContribution: 30, totalPrice: 45 });

    await BookingServices.updateBookingInDB(BOOKING, { bookingStatus: "cancelled" } as any, admin as any);
    const written = (findOneAndUpdate.mock.calls.slice(-1)[0] as any[])[1];
    const set = written.$set ?? written;
    expect(set).toMatchObject({ passengerCoPay: 10, organizationContribution: 25, totalPrice: 35 });
    expect(set.originalQuote).toMatchObject({ totalPrice: 47.38, passengerCoPay: 10, organizationContribution: 37.38 });
  });

  it("cancel well ahead is free", async () => {
    mockCounty = { cancellationNoShow: FEES, timezone: "America/New_York" };
    bookingDoc = makeDoc({ bookingStatus: "confirmed", countyId: COUNTY, passengerCoPay: 10, organizationContribution: 37.38 });
    const preview = await BookingServices.getCancelPreviewFromDB(BOOKING, admin as any);
    expect(preview.cancel).toMatchObject({ freeCancel: true, totalPrice: 0, freeWindowHours: 2 });
  });
});
