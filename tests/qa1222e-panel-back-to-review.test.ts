// QA 12/22 round 6 #9: moving a trip back to Pending Review tells the rider
// "under review again" (not "driver change"); the removed driver and staff
// keep the one "driver removed" notice.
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

jest.mock("../src/app/modules/booking/booking.model", () => ({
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
jest.mock("../src/app/modules/user", () => ({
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
jest.mock("../src/app/modules/driverduty", () => ({
  isDriverOnDuty: (...a: any[]) => isDriverOnDuty(...a),
}));
jest.mock("../src/app/modules/driverDocuments", () => ({
  expiredDocumentDutyBlock: jest.fn(async () => null),
  expiringRequiredDocuments: jest.fn(async () => []),
}));
/** The driver's vehicle link + vehicle (null = no vehicle). */
let vehicleLink: any = null;
jest.mock("../src/app/modules/vehicleassign", () => ({
  VehicleAssign: { findOne: () => makeQuery(vehicleLink) },
}));
jest.mock("../src/app/modules/vehicle", () => ({
  Vehicle: {
    findById: () =>
      makeQuery({ _id: VEHICLE, manufacturer: "Toyota", model: "Sienna", licensePlateNumber: "ABC123" }),
  },
}));
let mockCounty: any = null;
jest.mock("../src/app/modules/serviceAndTariff", () => ({
  County: { findById: () => makeQuery(mockCounty) },
}));
jest.mock("../src/app/modules/booking/booking.contractRules", () => ({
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
jest.mock("../src/app/modules/booking/pricing/tripQuote", () => ({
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
jest.mock("../src/app/modules/booking/booking.copay", () => ({
  handlePayment: jest.fn(),
  chargeCopayOnArrival: jest.fn(),
}));
jest.mock("../src/app/modules/booking/booking.events", () => ({
  emitBookingStatus: jest.fn(),
}));
jest.mock("../src/app/modules/recentAddress", () => ({
  RecentAddressServices: { recordAddresses: jest.fn(async () => 1) },
}));
jest.mock("../src/app/modules/tripActivity", () => ({
  TripActivityServices: { recordTripActivity: jest.fn(async () => undefined) },
}));
const createSystemLog = jest.fn(async (..._a: any[]) => null);
jest.mock("../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: (...a: any[]) => createSystemLog(...a) },
  collectSystemLogChanges: () => [{ field: "bookingStatus", before: "assigned", after: "cancelled" }],
}));
jest.mock("../src/helpers/notificationsHelper", () => ({
  sendNotifications: jest.fn(),
  sendPushNotification: jest.fn(),
  notifyAdmins: jest.fn(),
  notifyStaff: jest.fn(async () => 1),
  emitToUsers: jest.fn(),
}));
jest.mock("../src/queue/booking.queue", () => ({}));
jest.mock("../src/firebase", () => ({}));
jest.mock("../src/config/redis.config", () => ({ RedisClient: {} }));

import { updateBookingInDB } from "../src/app/modules/booking/booking.update.service";
import { NOTIFY_EVENTS } from "../src/app/modules/notify/notify.catalog";
import { effectiveEvent } from "../src/app/modules/notify/notify.settings";

const notifyMock = jest.requireMock("../src/app/modules/notify") as { notify: jest.Mock };
const lastUpdate = () => (findOneAndUpdate.mock.calls.slice(-1)[0] as any[])[1];
/** noticeTripUpdated runs in the background: let it finish. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
/** notify() calls that reach `driverId` as the trip's driver. */
const driverNotices = (driverId: string) =>
  notifyMock.notify.mock.calls.filter(([key, ctx]: any[]) => {
    const toDriver = NOTIFY_EVENTS[key]?.channels.driver?.length && (!ctx.only || ctx.only.includes("driver"));
    return toDriver && String(ctx.booking?.driverId ?? ctx.driverId ?? "") === driverId;
  });

beforeEach(() => {
  bookingDoc = makeDoc({ isApproved: "approved" });
  vehicleLink = null;
  mockCounty = null;
  jest.clearAllMocks();
  findOneAndUpdate.mockImplementation(async (_f: any, update: any) => {
    const { $inc, ...set } = update;
    return makeDoc({ ...bookingDoc.toObject(), ...set, assignSeq: 1 + ($inc?.assignSeq ?? 0) });
  });
});

const callsOf = (key: string) => notifyMock.notify.mock.calls.filter((c: any[]) => c[0] === key);
const reachesRider = (key: string, ctx: any) =>
  Boolean(NOTIFY_EVENTS[key]?.channels.rider?.length) && (!ctx.only || ctx.only.includes("rider"));

describe("Back to Pending Review: rider wording", () => {
  it("rider gets one 'under review again' notice, not 'driver change'", async () => {
    await updateBookingInDB(BOOKING, { bookingStatus: "pending" } as any, admin as any);
    await settle();
    const review = callsOf("trip.back_to_review");
    expect(review).toHaveLength(1);
    expect(NOTIFY_EVENTS["trip.back_to_review"].templates.rider!.body).toMatch(/under review again/);
    expect(NOTIFY_EVENTS["trip.back_to_review"].channels).toEqual({ rider: ["push"] });
    const toRider = notifyMock.notify.mock.calls.filter(([k, ctx]: any[]) => reachesRider(k, ctx));
    expect(toRider.map((c: any[]) => c[0])).toEqual(["trip.back_to_review"]);
  });

  it("the removed driver and staff keep the one 'driver removed' notice", async () => {
    await updateBookingInDB(BOOKING, { bookingStatus: "pending" } as any, admin as any);
    await settle();
    const removed = callsOf("trip.driver_removed");
    expect(removed).toHaveLength(1);
    expect(removed[0][1].only).toEqual(["driver", "dispatch", "admin"]);
    expect(driverNotices(DRIVER)).toHaveLength(1);
    // One staff notice: the review event has no staff channel.
    const staffEvents = notifyMock.notify.mock.calls.filter(
      ([k, ctx]: any[]) => NOTIFY_EVENTS[k]?.channels.dispatch?.length && (!ctx.only || ctx.only.includes("dispatch")),
    );
    expect(staffEvents.map((c: any[]) => c[0])).toEqual(["trip.driver_removed"]);
    expect(removed[0][1].dedupeKey).toMatch(/^trip\.driver_removed:/);
    expect(callsOf("trip.back_to_review")[0][1].dedupeKey).toMatch(new RegExp(`^trip\\.back_to_review:${BOOKING}:\\d+$`));
  });

  it("the older live path does not also tell the rider (covered by notify)", async () => {
    await updateBookingInDB(BOOKING, { bookingStatus: "pending" } as any, admin as any);
    await settle();
    const { emitBookingStatus } = jest.requireMock("../src/app/modules/booking/booking.events");
    const opts = emitBookingStatus.mock.calls.slice(-1)[0]?.[3];
    expect(opts?.coveredByNotify).toContain("rider");
  });

  it("a plain unassign (not back to review) still says 'driver change' to the rider", async () => {
    await updateBookingInDB(BOOKING, { driverId: null } as any, admin as any);
    await settle();
    expect(callsOf("trip.back_to_review")).toHaveLength(0);
    const removed = callsOf("trip.driver_removed");
    expect(removed).toHaveLength(1);
    expect(removed[0][1].only).toBeUndefined();
  });

  it("a trip without a driver moved back to review: rider told, no driver notice", async () => {
    bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "confirmed", isApproved: "approved" });
    await updateBookingInDB(BOOKING, { bookingStatus: "pending" } as any, admin as any);
    await settle();
    expect(callsOf("trip.back_to_review")).toHaveLength(1);
    expect(callsOf("trip.driver_removed")).toHaveLength(0);
  });
});
