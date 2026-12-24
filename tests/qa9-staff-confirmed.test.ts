// QA 23 Dec 2026 interim report, P0 (D78-81, LOGISS-970FF7): a staff status
// edit is never a driver arrival and never charges the co-pay.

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
let linkedLeg: any = null;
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
    findOne: () => makeQuery(linkedLeg),
    updateOne: jest.fn(async () => ({})),
    updateMany: (...a: any[]) => bookingUpdateMany(...a),
    create: (doc: any) => bookingCreate(doc),
    countDocuments: jest.fn(async () => 11),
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
jest.mock("../src/redis/redis.service", () => ({ redisService: {} }));

import {
  getAssignCheckFromDB,
  getCancelPreviewFromDB,
  updateBookingInDB,
} from "../src/app/modules/booking/booking.update.service";
import { describeCancelRules } from "../src/app/modules/booking/booking.cancelRules";
import { chargeCopayOnArrival } from "../src/app/modules/booking/booking.copay";

const lastUpdate = () => (findOneAndUpdate.mock.calls.slice(-1)[0] as any[])[1];

beforeEach(() => {
  bookingDoc = makeDoc();
  vehicleLink = null;
  linkedLeg = null;
  mockCounty = null;
  jest.clearAllMocks();
  findOneAndUpdate.mockImplementation(async (_f: any, update: any) => {
    const { $inc, ...set } = update;
    const doc = makeDoc({ ...bookingDoc.toObject(), ...set });
    if ($inc?.assignSeq) doc.assignSeq = (bookingDoc.assignSeq ?? 0) + $inc.assignSeq;
    return doc;
  });
});


const driver = { id: DRIVER, role: "DRIVER" };
const dispatcher = { id: "64b7f0c2a1b2c3d4e5f6a002", role: "DISPATCHER" };

describe("staff set Confirmed on a trip with a driver (970FF7)", () => {
  it.each([["admin", admin], ["dispatcher", dispatcher]])(
    "%s: Assigned -> Confirmed takes the driver and vehicle off; no arrival, no charge",
    async (_who, user) => {
      bookingDoc = makeDoc({ vehicleId: VEHICLE, vehicle: { make: "Toyota" } });
      await updateBookingInDB(BOOKING, { bookingStatus: "confirmed" } as any, user as any);
      const update = lastUpdate();
      expect(update).toMatchObject({
        bookingStatus: "confirmed",
        driverId: null,
        vehicleId: null,
        vehicle: null,
        $inc: { assignSeq: 1 },
      });
      expect(update.driverArrivedAt).toBeUndefined();
      expect(chargeCopayOnArrival).not.toHaveBeenCalled();
    },
  );

  it("sending it twice does not charge or stamp anything either", async () => {
    bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "confirmed" });
    await updateBookingInDB(BOOKING, { bookingStatus: "confirmed" } as any, admin as any);
    expect(lastUpdate().driverArrivedAt).toBeUndefined();
    expect(chargeCopayOnArrival).not.toHaveBeenCalled();
  });

  it("approving a trip that already has its driver keeps it assigned", async () => {
    bookingDoc = makeDoc({ isApproved: "pending" });
    await updateBookingInDB(
      BOOKING,
      { isApproved: "approved", bookingStatus: "confirmed" } as any,
      admin as any,
    );
    expect(lastUpdate()).toMatchObject({ isApproved: "approved", bookingStatus: "assigned" });
    expect(lastUpdate().driverId).toBeUndefined();
    expect(chargeCopayOnArrival).not.toHaveBeenCalled();
  });

  it("refuses contradicting or en-route requests and saves nothing", async () => {
    await expect(
      updateBookingInDB(BOOKING, { bookingStatus: "confirmed", driverId: DRIVER } as any, admin as any),
    ).rejects.toThrow(/stays Assigned/);
    bookingDoc = makeDoc({ bookingStatus: "in-progress" });
    await expect(
      updateBookingInDB(BOOKING, { bookingStatus: "confirmed" } as any, admin as any),
    ).rejects.toThrow(/already on the way/);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(chargeCopayOnArrival).not.toHaveBeenCalled();
  });

  it("staff can still record an arrival when they say so", async () => {
    bookingDoc = makeDoc({ bookingStatus: "in-progress" });
    await updateBookingInDB(BOOKING, { bookingStatus: "confirmed", markArrived: true } as any, admin as any);
    expect(lastUpdate().driverArrivedAt).toMatch(/^\d{4}-/);
    expect(lastUpdate().markArrived).toBeUndefined();
    expect(chargeCopayOnArrival).toHaveBeenCalledTimes(1);
  });

  it("removing the driver clears an arrival that was theirs", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed", driverArrivedAt: "2026-12-23 17:45:08" });
    await updateBookingInDB(BOOKING, { driverId: null } as any, admin as any);
    expect(lastUpdate()).toMatchObject({ driverId: null, driverArrivedAt: "" });
  });
});

describe("the driver app flow is unchanged", () => {
  it.each([
    ["assigned", "in-progress", undefined],
    ["in-progress", "confirmed", "driverArrivedAt"],
    ["confirmed", "trip-started", "driverPicupAt"],
    ["trip-started", "trip-completed", "driverDropOffAt"],
  ])("%s -> %s", async (from, to, stamp) => {
    bookingDoc = makeDoc({ bookingStatus: from });
    await updateBookingInDB(BOOKING, { bookingStatus: to } as any, driver as any);
    expect(lastUpdate().bookingStatus).toBe(to);
    expect(lastUpdate().driverId).toBeUndefined();
    if (stamp) expect(lastUpdate()[stamp]).toMatch(/^\d{4}-/);
    expect(chargeCopayOnArrival).toHaveBeenCalledTimes(to === "confirmed" ? 1 : 0);
  });

  it("a repeated Arrived tap does not charge again", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed", driverArrivedAt: "2099-01-01 10:00:00" });
    await updateBookingInDB(BOOKING, { bookingStatus: "confirmed" } as any, driver as any);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(chargeCopayOnArrival).not.toHaveBeenCalled();
  });

  it("a driver can't use markArrived to skip En route", async () => {
    await expect(
      updateBookingInDB(BOOKING, { bookingStatus: "confirmed", markArrived: true } as any, driver as any),
    ).rejects.toThrow();
  });
});

describe("funding source captures the co-pay after a completed trip", () => {
  const step = async (from: string, to: string, over: any = {}) => {
    bookingDoc = makeDoc({ bookingStatus: from, ...over });
    await updateBookingInDB(BOOKING, { bookingStatus: to } as any, driver as any);
  };
  afterEach(() => {
    mockCounty = null;
  });

  it("setting on: nothing at arrival, one charge at drop-off", async () => {
    mockCounty = { captureCopayAfterCompletedTrip: true };
    await step("in-progress", "confirmed");
    expect(chargeCopayOnArrival).not.toHaveBeenCalled();
    await step("trip-started", "trip-completed");
    expect(chargeCopayOnArrival).toHaveBeenCalledTimes(1);
  });

  it("setting on, already paid: never charged again", async () => {
    mockCounty = { captureCopayAfterCompletedTrip: true };
    await step("trip-started", "trip-completed", { paymentStatus: "paid" });
    expect(chargeCopayOnArrival).not.toHaveBeenCalled();
  });

  it("setting off: at arrival only, as before", async () => {
    mockCounty = { captureCopayAfterCompletedTrip: false };
    await step("in-progress", "confirmed");
    await step("trip-started", "trip-completed");
    expect(chargeCopayOnArrival).toHaveBeenCalledTimes(1);
  });
});

describe("no-show before the pickup time", () => {
  const body = () => ({ bookingStatus: "no-show", noShowReason: "Not there" }) as any;
  it("staff: refused before, allowed after", async () => {
    await expect(updateBookingInDB(BOOKING, body(), admin as any)).rejects.toThrow(/before its pickup time/);
    bookingDoc = makeDoc({ serviceDate: "2020-01-02" });
    await updateBookingInDB(BOOKING, body(), admin as any);
    expect(lastUpdate().bookingStatus).toBe("no-show");
  });
});

describe("shown before saving", () => {
  it("assign check: overlap and missing vehicle, nothing saved", async () => {
    bookingFind.mockReturnValueOnce(makeQuery([{ _id: "64b7f0c2a1b2c3d4e5970fe9", pickupTime: "10:00" }]));
    const { warnings, needsReason } = await getAssignCheckFromDB(BOOKING, DRIVER, admin as any);
    expect(needsReason).toBe(true);
    expect(warnings.join(" ")).toMatch(/LOGISS-970FE9/);
    expect(warnings.join(" ")).toMatch(/no active vehicle/);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("cancel preview names the leg and the series trips that stay open", async () => {
    linkedLeg = { _id: "64b7f0c2a1b2c3d4e5855d9e", legRole: "return", serviceDate: "2027-01-01", pickupTime: "2:00 PM" };
    bookingDoc = makeDoc({ linkedLegId: linkedLeg._id, recurringBatchId: "b1" });
    const out: any = await getCancelPreviewFromDB(BOOKING, admin as any);
    expect(out.related).toEqual({
      linkedLeg: { tripNumber: "LOGISS-855D9E", legRole: "return", serviceDate: "2027-01-01", pickupTime: "2:00 PM" },
      seriesOpenCount: 11,
    });
  });
});

describe("QA 24 Dec 2026: a driver never approves a trip on the way", () => {
  it.each([
    { driverId: DRIVER },
    { driverId: DRIVER, bookingStatus: "assigned" },
  ])("refuses %j on a trip in Pending Review", async (body) => {
    bookingDoc = makeDoc({ bookingStatus: "pending", isApproved: "pending", driverId: undefined });
    await expect(updateBookingInDB(BOOKING, body as any, admin as any)).rejects.toThrow(
      "still in Pending Review",
    );
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("still allows an approval that names the driver, and an approved trip", async () => {
    vehicleLink = { vehicleId: VEHICLE };
    bookingDoc = makeDoc({ bookingStatus: "pending", isApproved: "pending", driverId: undefined });
    await updateBookingInDB(
      BOOKING,
      { driverId: DRIVER, bookingStatus: "assigned", isApproved: "approved" } as any,
      admin as any,
    );
    expect(lastUpdate()).toMatchObject({ bookingStatus: "assigned", isApproved: "approved" });
    bookingDoc = makeDoc({ bookingStatus: "confirmed", isApproved: "approved", driverId: undefined });
    await updateBookingInDB(BOOKING, { driverId: DRIVER, bookingStatus: "assigned" } as any, admin as any);
    expect(lastUpdate()).toMatchObject({ bookingStatus: "assigned" });
  });
});

it("cancel rules: no charge sentence when nobody is charged for a no-show", () => {
  const fees = { noShowPassenger: 5, noShowFundingSource: 25 };
  const rules = (noShowOutcome: any) =>
    describeCancelRules({ fees: fees as any, fundingSourceName: "X", noShowOutcome }).noShow;
  expect(rules("none")).toHaveLength(1);
  expect(rules("none")[0]).toContain("nobody is charged");
  expect(rules("both")).toHaveLength(2);
});

describe("QA 23 Dec 2026 (D74-77): a conflict needs a reason", () => {
  const clash = () =>
    bookingFind.mockReturnValueOnce(makeQuery([{ _id: "64b7f0c2a1b2c3d4e5970fe9", pickupTime: "10:30" }]));
  const free = () => (bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "confirmed" }));
  const assign = (extra: any = {}) =>
    updateBookingInDB(BOOKING, { driverId: DRIVER, ...extra } as any, admin as any);

  it.each([undefined, "", "   ", 5])("refused without one (%p), nothing saved", async (assignOverrideReason) => {
    vehicleLink = { vehicleId: VEHICLE };
    free();
    clash();
    await expect(assign({ assignOverrideReason })).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/LOGISS-970FE9.*Enter a reason to assign anyway/),
    });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });
  it("saved with one; the reason is logged and never stored as a trip field", async () => {
    vehicleLink = { vehicleId: VEHICLE };
    free();
    clash();
    await assign({ assignOverrideReason: " only wheelchair van today " });
    expect(lastUpdate()).not.toHaveProperty("assignOverrideReason");
    expect(createSystemLog.mock.calls.slice(-1)[0][0].metadata).toMatchObject({
      assignOverrideReason: "only wheelchair van today",
      overridden: [expect.stringMatching(/LOGISS-970FE9/)],
    });
  });
  it("no conflict or off duty only: no reason asked; unassign never asks", async () => {
    vehicleLink = { vehicleId: VEHICLE };
    isDriverOnDuty.mockResolvedValueOnce(false);
    free();
    await assign();
    bookingDoc = makeDoc();
    vehicleLink = null;
    await updateBookingInDB(BOOKING, { driverId: null } as any, admin as any);
    expect(findOneAndUpdate).toHaveBeenCalledTimes(2);
  });
  it("a client can't write the hold or GPS note", async () => {
    await updateBookingInDB(BOOKING, { tripNote: "x", copayHold: { status: "held" }, gpsMileageNote: "y" } as any, admin as any);
    expect(lastUpdate()).not.toHaveProperty("copayHold");
    expect(lastUpdate()).not.toHaveProperty("gpsMileageNote");
  });
});
