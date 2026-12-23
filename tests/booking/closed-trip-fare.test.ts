// QA 23 Dec 2026 round 7 (P0, P2a): correcting a closed trip never re-prices it.
// Mocks copied from closed-trip-edit.test.ts.
/** Chainable fake of a Mongoose query. */
const makeQuery = (result: any) => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate", "lean"]) {
    q[name] = () => q;
  }
  q.exec = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  return q;
};

const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const DRIVER = "64b7f0c2a1b2c3d4e5f60003";
const OTHER_DRIVER = "64b7f0c2a1b2c3d4e5f60004";
const BOOKING = "64b7f0c2a1b2c3d4e5f6b001";
const COUNTY = "64b7f0c2a1b2c3d4e5f6c001";
const VEHICLE = "64b7f0c2a1b2c3d4e5f6e001";
const admin = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "SUPER_ADMIN" };
const dispatcher = { id: "64b7f0c2a1b2c3d4e5f6a002", role: "DISPATCHER" };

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
    appointmentTime: "11:00",
    pickupLocation: [-77.5, 37.4],
    dropOffLocation: [-77.4, 37.5],
    countyId: COUNTY,
    ...over,
  };
  doc.toObject = () => {
    const { toObject: _t, ...rest } = doc;
    return rest;
  };
  return doc;
};

const findOneAndUpdate = jest.fn();
const bookingUpdateMany = jest.fn(async (..._a: any[]) => ({}));
const bookingFind = jest.fn((..._a: any[]) => makeQuery([]));
const bookingCreate = jest.fn(async (doc: any) => ({
  _id: BOOKING,
  ...doc,
  toObject: () => ({ _id: BOOKING, ...doc }),
}));

jest.mock("../../src/app/modules/booking/booking.model", () => ({
  Booking: {
    find: (...a: any[]) => bookingFind(...a),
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
    updateMany: (...a: any[]) => bookingUpdateMany(...a),
    create: (doc: any) => bookingCreate(doc),
    countDocuments: jest.fn(async () => 0),
    deleteMany: jest.fn(),
  },
}));
jest.mock("../../src/app/modules/user", () => ({
  User: {
    find: () => makeQuery([]),
    findOne: (f: any) => makeQuery({ _id: f?._id }),
    findById: (id: string) =>
      makeQuery({
        _id: id,
        role: id === RIDER ? "USER" : id === DRIVER ? "DRIVER" : "SUPER_ADMIN",
        firstName: id === DRIVER ? "Hasib" : "Ann",
        lastName: id === DRIVER ? "Rahmani" : "Admin",
      }),
  },
  assertRiderInScope: jest.fn(),
}));
const isDriverOnDuty = jest.fn(async (..._a: any[]) => true);
jest.mock("../../src/app/modules/driverduty", () => ({
  isDriverOnDuty: (...a: any[]) => isDriverOnDuty(...a),
}));
jest.mock("../../src/app/modules/driverDocuments", () => ({
  expiredDocumentDutyBlock: jest.fn(async () => null),
  expiringRequiredDocuments: jest.fn(async () => []),
}));
/** The driver's vehicle link + vehicle (null = no vehicle). */
let vehicleLink: any = null;
jest.mock("../../src/app/modules/vehicleassign", () => ({
  VehicleAssign: { findOne: () => makeQuery(vehicleLink) },
}));
jest.mock("../../src/app/modules/vehicle", () => ({
  Vehicle: {
    findById: () =>
      makeQuery({ _id: VEHICLE, manufacturer: "Toyota", model: "Sienna", licensePlateNumber: "ABC123" }),
  },
}));
let mockCounty: any = null;
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: { findById: () => makeQuery(mockCounty) },
}));
jest.mock("../../src/app/modules/booking/booking.contractRules", () => ({
  assertContractRulesBeforePrice: jest.fn(async () => ({
    county: { _id: COUNTY, payersId: null },
    zone: "inside",
    violations: [],
    overridden: false,
  })),
  assertMaxMilesAfterQuote: () => [],
  companionChargeFor: () => 0,
  evaluateContractRules: jest.fn(),
  evaluateRecurringDates: jest.fn(async () => []),
  loadCounty: jest.fn(),
}));
jest.mock("../../src/app/modules/booking/pricing/tripQuote", () => ({
  getTripPrice: jest.fn(async () => ({
    zone: "inside",
    billingMileage: 3,
    fundingSourceCharge: 10,
    organizationContribution: 10,
    passengerCoPay: 2,
    totalPrice: 12,
    legs: [],
  })),
}));
jest.mock("../../src/app/modules/booking/booking.copay", () => ({
  handlePayment: jest.fn(async () => ({ booking: { _id: BOOKING, bookingStatus: "completed", paymentStatus: "paid" } })),
  chargeCopayOnArrival: jest.fn(),
}));
jest.mock("../../src/app/modules/booking/booking.events", () => ({
  emitBookingStatus: jest.fn(),
}));
jest.mock("../../src/app/modules/recentAddress", () => ({
  RecentAddressServices: { recordAddresses: jest.fn(async () => 1) },
}));
jest.mock("../../src/app/modules/tripActivity", () => ({
  TripActivityServices: { recordTripActivity: jest.fn(async () => undefined) },
}));
const createSystemLog = jest.fn(async (..._a: any[]) => null);
jest.mock("../../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: (...a: any[]) => createSystemLog(...a) },
  collectSystemLogChanges: jest.requireActual("../../src/app/modules/systemLog/systemLog.service")
    .collectSystemLogChanges,
}));
jest.mock("../../src/helpers/notificationsHelper", () => ({
  sendNotifications: jest.fn(),
  sendPushNotification: jest.fn(),
  notifyAdmins: jest.fn(),
  notifyStaff: jest.fn(async () => 1),
  emitToUsers: jest.fn(),
}));
jest.mock("../../src/queue/booking.queue", () => ({}));
jest.mock("../../src/firebase", () => ({}));
jest.mock("../../src/config/redis.config", () => ({ RedisClient: {} }));

jest.mock("../../src/helpers/dataScope", () => ({
  getDataScope: jest.fn(async () => null),
  assertRecordInScope: jest.fn(),
  assertFundingSourceAllowed: jest.fn(),
}));

import { updateBookingInDB } from "../../src/app/modules/booking/booking.update.service";
import { getTripPrice } from "../../src/app/modules/booking/pricing/tripQuote";

const auditEntries = () =>
  bookingUpdateMany.mock.calls.map((c: any[]) => c[1]?.$push?.auditTrail).filter(Boolean);
const FARE_KEYS = [
  "passengerCoPay",
  "organizationContribution",
  "totalPrice",
  "paymentStatus",
  "cancellationOutcome",
  "noShowOutcome",
  "originalQuote",
  "cancelledBy",
  "noShowAt",
  "noShowBy",
];
const savedSet = () => findOneAndUpdate.mock.calls[0][1];
const expectFareUntouched = () => {
  expect(getTripPrice).not.toHaveBeenCalled();
  expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
  const set = savedSet();
  for (const k of FARE_KEYS) expect(set).not.toHaveProperty(k);
};

// The fees a county would charge if the cancel / no-show ran again.
const FEES_COUNTY = {
  _id: COUNTY,
  timezone: "America/New_York",
  cancellationNoShow: {
    freeCancellationWindowHours: 2,
    lateCancellationPassenger: 1,
    lateCancellationFundingSource: 5,
    noShowPassenger: 7,
    noShowFundingSource: 9,
  },
};

/** What the dashboard sends for "change only the pickup time". */
const pickupOnly = (over: any = {}) => ({
  serviceDate: "2099-01-01", // unchanged, sent with the time
  pickupTime: "10:30 AM",
  correctionReason: "Rider called: pickup was later",
  ...over,
});

beforeEach(() => {
  vehicleLink = null;
  mockCounty = FEES_COUNTY;
  jest.clearAllMocks();
  findOneAndUpdate.mockImplementation(async (_f: any, update: any) => {
    const { $inc, ...set } = update;
    return makeDoc({ ...bookingDoc.toObject(), ...set });
  });
});

describe("P0: correcting a closed trip keeps its fare", () => {
  it("cancelled $0 / Nothing Owed (86819E): pickup time only", async () => {
    bookingDoc = makeDoc({
      bookingStatus: "cancelled",
      isApproved: "approved",
      passengerCoPay: 0,
      organizationContribution: 0,
      totalPrice: 0,
      paymentStatus: "paid",
      cancellationOutcome: "funding_source_only",
    });
    await updateBookingInDB(BOOKING, pickupOnly() as any, admin as any);
    expectFareUntouched();
    expect(savedSet().pickupTime).toBe("10:30 AM");
    const [entry] = auditEntries();
    expect(entry.summary).toMatch(/^Closed trip corrected by an administrator/);
    expect(entry.changes.map((c: any) => c.field)).not.toEqual(
      expect.arrayContaining(["passengerCoPay"]),
    );
  });

  it("no-show $0 / Nothing Owed (29BA43): pickup time only", async () => {
    bookingDoc = makeDoc({
      bookingStatus: "no-show",
      isApproved: "approved",
      driverId: undefined,
      passengerCoPay: 0,
      organizationContribution: 0,
      totalPrice: 0,
      paymentStatus: "paid",
      noShowAt: "2026-12-16 10:00:00",
    });
    await updateBookingInDB(BOOKING, pickupOnly() as any, admin as any);
    expectFareUntouched();
  });

  it("a $1 late-cancel fee stays, even when the form re-sends status 'cancelled'", async () => {
    bookingDoc = makeDoc({
      bookingStatus: "cancelled",
      isApproved: "approved",
      passengerCoPay: 1,
      organizationContribution: 5,
      totalPrice: 6,
      paymentStatus: "pending",
      cancellationReason: "Rider sick",
    });
    await updateBookingInDB(
      BOOKING,
      pickupOnly({ bookingStatus: "cancelled", cancellationReason: "Rider sick (called 9am)" }) as any,
      admin as any,
    );
    expectFareUntouched();
    const set = savedSet();
    expect(set).not.toHaveProperty("bookingStatus");
    // A correction of the cancel reason itself is still saved.
    expect(set.cancellationReason).toBe("Rider sick (called 9am)");
  });

  it("re-sending 'no-show' on a no-show trip does not re-charge or re-stamp it", async () => {
    bookingDoc = makeDoc({
      bookingStatus: "no-show",
      isApproved: "approved",
      passengerCoPay: 0,
      organizationContribution: 0,
      totalPrice: 0,
      paymentStatus: "paid",
    });
    await updateBookingInDB(BOOKING, pickupOnly({ bookingStatus: "no-show" }) as any, admin as any);
    expectFareUntouched();
  });

  it("declined trip: a correction keeps the fare and stays declined", async () => {
    bookingDoc = makeDoc({
      bookingStatus: "pending",
      isApproved: "rejected",
      driverId: undefined,
      passengerCoPay: 4,
      organizationContribution: 20,
      totalPrice: 24,
      paymentStatus: "pending",
    });
    await updateBookingInDB(
      BOOKING,
      pickupOnly({ bookingStatus: "pending", pickupLocation: [-77.6, 37.3] }) as any,
      admin as any,
    );
    expectFareUntouched();
    expect(savedSet()).not.toHaveProperty("isApproved");
  });

  it("completed Paid trip: a route / mobility correction does not re-price it", async () => {
    bookingDoc = makeDoc({
      bookingStatus: "completed",
      isApproved: "approved",
      passengerCoPay: 10,
      organizationContribution: 37.38,
      totalPrice: 47.38,
      paymentStatus: "paid",
      mobilityRequirements: "ambulatory",
    });
    await updateBookingInDB(
      BOOKING,
      pickupOnly({
        pickupLocation: [-77.6, 37.3],
        dropOffLocation: [-77.3, 37.6],
        mobilityRequirements: "wheelchair",
      }) as any,
      admin as any,
    );
    expectFareUntouched();
    expect(savedSet().mobilityRequirements).toBe("wheelchair");
  });

  it("notes-only edit: no billing change (unchanged)", async () => {
    bookingDoc = makeDoc({
      bookingStatus: "cancelled",
      isApproved: "approved",
      passengerCoPay: 0,
      totalPrice: 0,
      paymentStatus: "paid",
    });
    await updateBookingInDB(BOOKING, { internalPrivateNote: "called" } as any, dispatcher as any);
    expectFareUntouched();
  });

  it("an open trip is still re-priced (unchanged)", async () => {
    bookingDoc = makeDoc({ bookingStatus: "assigned", isApproved: "approved", passengerCoPay: 0 });
    await updateBookingInDB(BOOKING, { pickupLocation: [-77.6, 37.3] } as any, dispatcher as any);
    expect(getTripPrice).toHaveBeenCalledTimes(1);
    expect(savedSet().passengerCoPay).toBe(2);
    await new Promise((r) => setImmediate(r));
  });
});

describe("P2a: a correction that changes the fare records each amount old -> new", () => {
  it("copay, payer charge and total are on the entry", async () => {
    bookingDoc = makeDoc({
      bookingStatus: "cancelled",
      isApproved: "approved",
      passengerCoPay: 0,
      organizationContribution: 0,
      totalPrice: 0,
      paymentStatus: "paid",
    });
    // Whatever changes them (a hook, a later rule): the trail must say so.
    findOneAndUpdate.mockImplementationOnce(async (_f: any, update: any) =>
      makeDoc({
        ...bookingDoc.toObject(),
        ...update,
        passengerCoPay: 10,
        organizationContribution: 37.38,
        totalPrice: 47.38,
        paymentStatus: "pending",
      }),
    );
    await updateBookingInDB(BOOKING, pickupOnly() as any, admin as any);
    const [entry] = auditEntries();
    expect(entry.changes).toEqual(
      expect.arrayContaining([
        { field: "passengerCoPay", from: 0, to: 10 },
        { field: "organizationContribution", from: 0, to: 37.38 },
        { field: "totalPrice", from: 0, to: 47.38 },
        // P2b: the label is resolved when written, from the values then.
        { field: "paymentStatus", from: "nothing owed", to: "pending" },
      ]),
    );
  });

  // QA round 8 (P1): PREVIOUS BEHAVIOUR was no fare lines on an ordinary
  // edit; now any edit that changes the fare lists it (see qa8-edit-fields).
  it("an ordinary (non-correction) edit that re-prices lists the fare too (round 8 P1)", async () => {
    bookingDoc = makeDoc({ bookingStatus: "assigned", isApproved: "approved", passengerCoPay: 0, totalPrice: 0 });
    await updateBookingInDB(BOOKING, { pickupLocation: [-77.6, 37.3] } as any, dispatcher as any);
    const [entry] = auditEntries();
    expect(entry.changes).toEqual(
      expect.arrayContaining([
        { field: "passengerCoPay", from: 0, to: 2 },
        { field: "totalPrice", from: 0, to: 12 },
      ]),
    );
    await new Promise((r) => setImmediate(r));
  });
});

describe("P2b: the payment label is stored when the entry is written", () => {
  it("a cancel to $0 stores 'nothing owed' on the entry itself", async () => {
    bookingDoc = makeDoc({
      bookingStatus: "assigned",
      isApproved: "approved",
      passengerCoPay: 10,
      organizationContribution: 30,
      totalPrice: 40,
      paymentStatus: "pending",
      serviceDate: "2099-01-01",
      pickupTime: "10:00 AM",
    });
    await updateBookingInDB(BOOKING, { bookingStatus: "cancelled" } as any, admin as any);
    const [entry] = auditEntries();
    expect(entry.changes).toEqual(
      expect.arrayContaining([{ field: "paymentStatus", from: "pending", to: "nothing owed" }]),
    );
    await new Promise((r) => setImmediate(r));
  });
});
