// QA 23 Dec 2026 round 8, VERIFY (QA could not test these): no card charge
// or refund on a closed-trip correction or on "Mark completed", and the
// closed-trip edit rules for a full panel save. Unlike closed-trip-fare /
// closed-trip-edit tests, booking.copay is REAL here; Stripe
// (config/stripe) and every helpers/stripeCopay export are recording fakes,
// so any path that would charge, open a checkout or refund is caught.
// Mocks otherwise copied from closed-trip-fare.test.ts.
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
jest.mock("../../src/app/modules/payment", () => ({ Payment: { findOne: () => makeQuery(null) } }));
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
/** Every Stripe call (any depth: stripe.refunds.create, paymentIntents.create, ...). */
const mockStripeCalls: string[] = [];
jest.mock("../../src/config/stripe", () => {
  const deep = (path: string): any =>
    new Proxy(function () {}, {
      get: (_t, prop) => (prop === "then" ? undefined : deep(`${path}.${String(prop)}`)),
      apply: () => {
        mockStripeCalls.push(path);
        return Promise.resolve({});
      },
    });
  return { __esModule: true, default: deep("stripe") };
});
/** Every helpers/stripeCopay export (chargeSavedCard, createCopayCheckoutSession, ...). */
const mockStripeHelperCalls: string[] = [];
jest.mock("../../src/helpers/stripeCopay", () =>
  new Proxy(
    { __esModule: true },
    {
      get: (t: any, prop) =>
        prop in t
          ? t[prop]
          : (...a: any[]) => {
              mockStripeHelperCalls.push(String(prop));
              return Promise.resolve(a.length ? {} : undefined);
            },
    },
  ),
);
jest.mock("../../src/app/modules/funding_sources", () => ({
  isRiderFullyCovered: jest.fn(async () => false),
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

import * as copay from "../../src/app/modules/booking/booking.copay";

const FARE_KEYS = ["passengerCoPay", "organizationContribution", "totalPrice", "paymentStatus", "originalQuote"];
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return e;
  }
  throw new Error("expected the update to be refused");
};
const handlePayment = jest.spyOn(copay, "handlePayment");
const chargeOnArrival = jest.spyOn(copay, "chargeCopayOnArrival");
const expectNoMoneyMoved = () => {
  expect(handlePayment).not.toHaveBeenCalled();
  expect(chargeOnArrival).not.toHaveBeenCalled();
  expect(mockStripeCalls).toEqual([]);
  expect(mockStripeHelperCalls).toEqual([]);
};
const savedSet = () => findOneAndUpdate.mock.calls[0][1];

/**
 * The trip as the dashboard's full Edit Details form re-sends it (unchanged
 * values). The dashboard's Edit Details patch has no status (tripPanel.ts
 * editDetailsPatch); a re-sent "completed" is covered separately below.
 */
const fullForm = (doc: any, over: any = {}) => ({
  serviceDate: doc.serviceDate,
  pickupTime: doc.pickupTime,
  appointmentTime: doc.appointmentTime,
  pickupLocation: doc.pickupLocation,
  dropOffLocation: doc.dropOffLocation,
  mobilityRequirements: doc.mobilityRequirements,
  passengerSeats: doc.passengerSeats,
  tripNote: doc.tripNote,
  internalPrivateNote: doc.internalPrivateNote,
  driverId: doc.driverId,
  ...over,
});

const PAID_COMPLETED = {
  bookingStatus: "completed",
  isApproved: "approved",
  passengerCoPay: 10,
  organizationContribution: 37.38,
  totalPrice: 47.38,
  paymentStatus: "paid",
  mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d001",
  passengerSeats: 1,
  tripNote: "old",
  internalPrivateNote: "",
};

beforeEach(() => {
  vehicleLink = null;
  mockCounty = null;
  jest.clearAllMocks();
  mockStripeCalls.length = 0;
  mockStripeHelperCalls.length = 0;
  findOneAndUpdate.mockImplementation(async (_f: any, update: any) => {
    const { $inc, ...set } = update;
    return makeDoc({ ...bookingDoc.toObject(), ...set });
  });
});

describe("VERIFY: correcting a completed, Paid trip", () => {
  it("admin correction (mobility, places, pickup): fare and payment kept, no charge, no refund", async () => {
    bookingDoc = makeDoc(PAID_COMPLETED);
    await updateBookingInDB(
      BOOKING,
      fullForm(bookingDoc, {
        mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d002",
        pickupLocation: [-77.6, 37.3],
        dropOffLocation: [-77.3, 37.6],
        pickupTime: "10:30 AM",
        correctionReason: "Rider used a wheelchair",
      }) as any,
      admin as any,
    );
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    const set = savedSet();
    for (const k of FARE_KEYS) expect(set).not.toHaveProperty(k);
    expect(set).not.toHaveProperty("bookingStatus");
    expect(set.mobilityRequirements).toBe("64b7f0c2a1b2c3d4e5f6d002");
    expect(getTripPrice).not.toHaveBeenCalled();
    expectNoMoneyMoved();
  });

  it("dispatcher: the same save is refused (403); a notes-only full-form save goes through; nothing charged", async () => {
    bookingDoc = makeDoc(PAID_COMPLETED);
    const err = await failure(
      updateBookingInDB(BOOKING, fullForm(bookingDoc, { mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d002" }) as any, dispatcher as any),
    );
    expect(err.statusCode).toBe(403);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    await updateBookingInDB(
      BOOKING,
      fullForm(bookingDoc, { tripNote: "Side door", internalPrivateNote: "Called rider" }) as any,
      dispatcher as any,
    );
    const set = savedSet();
    expect(set.tripNote).toBe("Side door");
    expect(set.internalPrivateNote).toBe("Called rider");
    for (const k of FARE_KEYS) expect(set).not.toHaveProperty(k);
    expectNoMoneyMoved();
  });

  it.each([undefined, "", "abcd", "  ab  "])(
    "admin: a non-notes change with reason %p (under 5 characters) is refused (400)",
    async (correctionReason) => {
      bookingDoc = makeDoc(PAID_COMPLETED);
      const err = await failure(
        updateBookingInDB(
          BOOKING,
          fullForm(bookingDoc, { mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d002", correctionReason }) as any,
          admin as any,
        ),
      );
      expect(err.statusCode).toBe(400);
      expect(err.message).toMatch(/^#LOGISS-F6B001 is closed: enter a reason/);
      expect(findOneAndUpdate).not.toHaveBeenCalled();
      expectNoMoneyMoved();
    },
  );
});

describe("VERIFY: completed trip, status 'completed' re-sent by another client", () => {
  it("is refused (400 'already completed') before anything is saved or charged (current behaviour)", async () => {
    bookingDoc = makeDoc(PAID_COMPLETED);
    const err = await failure(
      updateBookingInDB(
        BOOKING,
        fullForm(bookingDoc, { bookingStatus: "completed", pickupTime: "10:30 AM", correctionReason: "Pickup was later" }) as any,
        admin as any,
      ),
    );
    expect(err.statusCode).toBe(400);
    expect(err.message).toBe("#LOGISS-F6B001 is already completed.");
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expectNoMoneyMoved();
  });
});

describe("VERIFY: \"Mark completed\" never charges a card", () => {
  const cases: [string, any][] = [
    ["cancelled, $1 late fee still pending", { bookingStatus: "cancelled", passengerCoPay: 1, organizationContribution: 5, totalPrice: 6, paymentStatus: "pending" }],
    ["no-show, $7 fee still pending", { bookingStatus: "no-show", passengerCoPay: 7, organizationContribution: 9, totalPrice: 16, paymentStatus: "pending" }],
    ["no-show, $0 nothing owed", { bookingStatus: "no-show", passengerCoPay: 0, organizationContribution: 0, totalPrice: 0, paymentStatus: "paid" }],
  ];
  it.each(cases)("%s: dispatcher and admin; without a saved quote the fare is kept", async (_name, fareOver) => {
    for (const actor of [dispatcher, admin]) {
      jest.clearAllMocks();
      bookingDoc = makeDoc({ isApproved: "approved", serviceDate: "2026-12-16", ...fareOver });
      // What the dashboard sends (mapPatchToApiPayload of the Mark completed patch).
      await updateBookingInDB(
        BOOKING,
        { bookingStatus: "completed", pickupLocation: bookingDoc.pickupLocation, dropOffLocation: bookingDoc.dropOffLocation, driverId: DRIVER } as any,
        actor as any,
      );
      const set = savedSet();
      expect(set.bookingStatus).toBe("completed");
      for (const k of FARE_KEYS) expect(set).not.toHaveProperty(k);
      expectNoMoneyMoved();
    }
  });

  // QA 24 Dec 2026 #1: the saved quote comes back, still without a charge.
  it("no-show with a saved quote: fare back, co-pay owed, no charge", async () => {
    bookingDoc = makeDoc({
      isApproved: "approved", serviceDate: "2026-12-16", bookingStatus: "no-show", paymentStatus: "paid",
      passengerCoPay: 0, organizationContribution: 0, totalPrice: 0,
      originalQuote: { totalPrice: 29.97, passengerCoPay: 5, organizationContribution: 24.97, recordedAt: new Date() },
    });
    await updateBookingInDB(BOOKING, { bookingStatus: "completed", driverId: DRIVER } as any, admin as any);
    expect(savedSet()).toMatchObject({ totalPrice: 29.97, passengerCoPay: 5, paymentStatus: "pending" });
    expectNoMoneyMoved();
  });

  it("control: a normal completion of a dropped-off unpaid trip does go to the co-pay charge (the spy works)", async () => {
    bookingDoc = makeDoc({ bookingStatus: "trip-completed", isApproved: "approved", passengerCoPay: 10, paymentStatus: "pending" });
    await updateBookingInDB(BOOKING, { bookingStatus: "completed" } as any, admin as any).catch(() => undefined);
    expect(handlePayment).toHaveBeenCalledTimes(1);
  });
});
