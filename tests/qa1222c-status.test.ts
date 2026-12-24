// QA round 3 (2026-12-22): "Driver Arrived" time only on a real arrival (R3-7),
// a required field can't be cleared by an edit (R3-5), and the no-show
// contract the dashboard uses (R3-3 / R3-4).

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
import { BookingValidations } from "../src/app/modules/booking/booking.validation";

const driverUser = { id: DRIVER, role: "DRIVER" };
const lastUpdate = () => (findOneAndUpdate.mock.calls.slice(-1)[0] as any[])[1];
const parseUpdate = (body: unknown) =>
  BookingValidations.updateBookingZodSchema.safeParse({ body });
const messages = (r: ReturnType<typeof parseUpdate>) =>
  r.success ? [] : r.error.issues.map((i) => i.message);

beforeEach(() => {
  bookingDoc = makeDoc();
  vehicleLink = null;
  mockCounty = null;
  jest.clearAllMocks();
  findOneAndUpdate.mockImplementation(async (_f: any, update: any) => {
    const { $inc, ...set } = update;
    return makeDoc({ ...bookingDoc.toObject(), ...set });
  });
});

describe("R3-7: driverArrivedAt is only written by an arrival", () => {
  it("is not written when staff approve a pending trip", async () => {
    bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "pending", isApproved: "pending" });
    const res: any = await updateBookingInDB(
      BOOKING,
      { isApproved: "approved", bookingStatus: "confirmed" } as any,
      admin as any,
    );
    expect(lastUpdate().bookingStatus).toBe("confirmed");
    expect(lastUpdate()).not.toHaveProperty("driverArrivedAt");
    expect(res.driverArrivedAt).toBeUndefined();
  });

  it("is not written by an edit that repeats the status of a confirmed trip", async () => {
    bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "confirmed", isApproved: "approved" });
    await updateBookingInDB(
      BOOKING,
      { bookingStatus: "confirmed", tripNote: "Use the side door" } as any,
      admin as any,
    );
    expect(lastUpdate().tripNote).toBe("Use the side door");
    expect(lastUpdate()).not.toHaveProperty("driverArrivedAt");
  });

  it("is not overwritten when a trip the driver already arrived at is edited", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed", driverArrivedAt: "2099-01-01 09:55:00" });
    await updateBookingInDB(BOOKING, { bookingStatus: "confirmed", tripNote: "x" } as any, admin as any);
    expect(lastUpdate()).not.toHaveProperty("driverArrivedAt");
  });

  it("is not written on unassign (assigned -> confirmed)", async () => {
    await updateBookingInDB(BOOKING, { driverId: null } as any, admin as any);
    expect(lastUpdate().bookingStatus).toBe("confirmed");
    expect(lastUpdate()).not.toHaveProperty("driverArrivedAt");
  });

  it("is written when the driver taps Arrived (en route -> confirmed)", async () => {
    bookingDoc = makeDoc({ bookingStatus: "in-progress" });
    await updateBookingInDB(BOOKING, { bookingStatus: "confirmed" } as any, driverUser as any);
    expect(lastUpdate().driverArrivedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  // QA 23 Dec 2026 (P0): staff must say it is an arrival; a bare "confirmed"
  // is an administrative status (see qa9-staff-confirmed.test.ts).
  it("is written when staff mark an assigned trip as arrived", async () => {
    await updateBookingInDB(BOOKING, { bookingStatus: "confirmed", markArrived: true } as any, admin as any);
    expect(lastUpdate().driverArrivedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it("still lets staff correct the time by hand", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed" });
    await updateBookingInDB(BOOKING, { driverArrivedAt: "2099-01-01 09:50" } as any, admin as any);
    expect(lastUpdate().driverArrivedAt).toBe("2099-01-01 09:50:00");
  });

  it("pickup and drop-off times are still stamped by their own step", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed" });
    await updateBookingInDB(BOOKING, { bookingStatus: "trip-started" } as any, driverUser as any);
    expect(lastUpdate().driverPicupAt).toBeDefined();
    expect(lastUpdate()).not.toHaveProperty("driverArrivedAt");
  });
});

describe("R3-5: an edit can't clear a required field", () => {
  it.each([
    ["pickupTime", "Pickup time is required and can't be empty."],
    ["appointmentTime", "Appointment time is required and can't be empty."],
    ["serviceDate", "Service date is required and can't be empty."],
  ])("%s: \"\", spaces and null are refused with a clear message", (field, message) => {
    for (const value of ["", "   ", null]) {
      const r = parseUpdate({ [field]: value, tripNote: "x" });
      expect(r.success).toBe(false);
      expect(messages(r)).toEqual([message]);
      if (!r.success) expect(r.error.issues[0].path).toEqual(["body", field]);
    }
  });

  it("an edit that leaves the field out, or sends a value, still passes", () => {
    expect(parseUpdate({ tripNote: "x" }).success).toBe(true);
    expect(parseUpdate({ bookingStatus: "cancelled", cancellationReason: "Rider Request" }).success).toBe(true);
    expect(parseUpdate({ driverId: null }).success).toBe(true);
    expect(
      parseUpdate({ pickupTime: "09:20 AM", appointmentTime: "10:00 AM", serviceDate: "2099-01-01", pickupTimeSource: "manual" })
        .success,
    ).toBe(true);
    expect(parseUpdate({ pickupTime: "WILL CALL" }).success).toBe(true);
  });
});

describe("R3-3 / R3-4: no-show contract (unchanged)", () => {
  it("bookingStatus no-show without noShowReason is refused", async () => {
    await expect(
      updateBookingInDB(BOOKING, { bookingStatus: "no-show" } as any, admin as any),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "A reason is required to mark a trip as no-show.",
    });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("bookingStatus no-show + noShowReason (+ note) saves a No Show", async () => {
    bookingDoc = makeDoc({ serviceDate: "2020-01-02" }); // the pickup time has passed
    const res: any = await updateBookingInDB(
      BOOKING,
      { bookingStatus: "no-show", noShowReason: " Rider No-Show ", note: "Waited 10 min" } as any,
      admin as any,
    );
    expect(res.bookingStatus).toBe("no-show");
    const set = lastUpdate();
    expect(set.noShowReason).toBe("Rider No-Show");
    expect(set.noShowAt).toBeDefined();
    expect(String(set.noShowBy)).toBe(admin.id);
    expect(set).not.toHaveProperty("cancelledBy");
    expect(set).not.toHaveProperty("cancellationReason");
    expect((createSystemLog.mock.calls[0] as any[])[0].metadata).toEqual({ note: "Waited 10 min" });
  });

  it("the schema allows noShowReason of 1..500 characters", () => {
    expect(parseUpdate({ bookingStatus: "no-show", noShowReason: "a".repeat(500) }).success).toBe(true);
    expect(parseUpdate({ bookingStatus: "no-show", noShowReason: "a".repeat(501) }).success).toBe(false);
    expect(parseUpdate({ bookingStatus: "no-show", noShowReason: "  " }).success).toBe(false);
  });

  it("a pending or closed trip can't be marked no-show", async () => {
    bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "pending" });
    await expect(
      updateBookingInDB(BOOKING, { bookingStatus: "no-show", noShowReason: "x" } as any, admin as any),
    ).rejects.toMatchObject({ statusCode: 400, message: "A pending trip cannot be marked as no-show." });
  });

  it("bookingStatus cancelled with a no-show reason text stays a cancel", async () => {
    const res: any = await updateBookingInDB(
      BOOKING,
      { bookingStatus: "cancelled", cancellationReason: "Rider No-Show" } as any,
      admin as any,
    );
    expect(res.bookingStatus).toBe("cancelled");
    expect(lastUpdate().cancellationReason).toBe("Rider No-Show");
  });
});
