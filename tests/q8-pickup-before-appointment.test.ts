// QA 23 Dec 2026 round 8 (P2): LOGISS-E4A056, a closed-trip correction saved
// pickup 7:35 AM with appointment 6:45 AM. An edit (open or closed trip) keeps
// the new-booking rule "Pickup time must be before the appointment time",
// with a 400 that names the trip number; nothing is saved.
// (Model / service mocks below are the qa1222c-status.test.ts harness.)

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
import { pickupAfterAppointmentError } from "../src/app/modules/booking/booking.pickupTime";

const parseUpdate = (body: unknown) =>
  BookingValidations.updateBookingZodSchema.safeParse({ body });
const REF = "LOGISS-F6B001";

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

const rejection = async (payload: Record<string, unknown>) => {
  try {
    await updateBookingInDB(BOOKING, payload as any, admin as any);
  } catch (e: any) {
    return { status: e.statusCode, message: String(e.message) };
  }
  return null;
};

describe("pickupAfterAppointmentError (pure rule)", () => {
  const e4a056 = { _id: "64b7f0c2a1b2c3d4e5e4a056", pickupTime: "6:00 AM", appointmentTime: "6:45 AM" };

  it("E4A056: pickup alone moved after the stored appointment is refused, with the trip number", () => {
    expect(pickupAfterAppointmentError(e4a056, { pickupTime: "7:35 AM" })).toBe(
      "LOGISS-E4A056: Pickup time 7:35 AM must be before the appointment time 6:45 AM.",
    );
  });

  it("appointment alone moved before the stored pickup is refused", () => {
    expect(pickupAfterAppointmentError(e4a056, { appointmentTime: "5:30 AM" })).toMatch(/LOGISS-E4A056/);
  });

  it("equal times are refused, like a new booking", () => {
    expect(pickupAfterAppointmentError(e4a056, { pickupTime: "06:45" })).not.toBeNull();
  });

  it("a valid change passes", () => {
    expect(pickupAfterAppointmentError(e4a056, { pickupTime: "6:15 AM" })).toBeNull();
  });

  it("an edit that does not change either time is never blocked (older data)", () => {
    const bad = { ...e4a056, pickupTime: "7:35 AM" };
    expect(pickupAfterAppointmentError(bad, {})).toBeNull();
    expect(pickupAfterAppointmentError(bad, { pickupTime: "7:35 AM", appointmentTime: "6:45 AM" })).toBeNull();
  });

  it("a return leg and a Will Call pickup are not compared", () => {
    expect(pickupAfterAppointmentError({ ...e4a056, legRole: "return" }, { pickupTime: "9:00 AM" })).toBeNull();
    expect(pickupAfterAppointmentError(e4a056, { pickupTime: "WILL CALL" })).toBeNull();
  });
});

describe("updateBookingInDB refuses pickup at/after appointment (400, nothing saved)", () => {
  it("open trip: pickup-only change", async () => {
    const r = await rejection({ pickupTime: "11:30" });
    expect(r?.status).toBe(400);
    expect(r?.message).toBe(`${REF}: Pickup time 11:30 AM must be before the appointment time 11:00 AM.`);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("closed trip correction by SUPER_ADMIN with a reason (E4A056 case)", async () => {
    bookingDoc = makeDoc({ bookingStatus: "completed", paymentStatus: "paid", pickupTime: "6:00 AM", appointmentTime: "6:45 AM" });
    const r = await rejection({ pickupTime: "7:35 AM", correctionReason: "Driver log shows later pickup" });
    expect(r?.status).toBe(400);
    expect(r?.message).toContain(REF);
    expect(r?.message).toContain("7:35 AM");
    expect(r?.message).toContain("6:45 AM");
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("both times sent: the order error comes from the service (with the trip number), not the schema", async () => {
    expect(parseUpdate({ pickupTime: "11:30", appointmentTime: "11:00" }).success).toBe(true);
    const r = await rejection({ pickupTime: "11:30", appointmentTime: "11:00" });
    expect(r?.message).toContain(REF);
  });

  it("the schema still refuses an unreadable time", () => {
    expect(parseUpdate({ pickupTime: "soon", appointmentTime: "11:00" }).success).toBe(false);
  });

  it("a valid pickup change is saved", async () => {
    await updateBookingInDB(BOOKING, { pickupTime: "10:15" } as any, admin as any);
    expect(findOneAndUpdate).toHaveBeenCalled();
  });
});
