// Client decision 23 Dec 2026 (closed trips): dispatchers edit notes only;
// administrators correct other fields with a mandatory reason, and the audit
// entry records who, when, every change (old -> new) and the reason.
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
/** Co-pay already collected for the trip (Transactions). */
let paidRow: any = null;
jest.mock("../../src/app/modules/payment", () => ({ Payment: { findOne: () => makeQuery(paidRow) } }));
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
import {
  assertClosedTripEdit,
  isClosedTrip,
} from "../../src/app/modules/booking/booking.closedTrip";

const auditEntries = () =>
  bookingUpdateMany.mock.calls.map((c: any[]) => c[1]?.$push?.auditTrail).filter(Boolean);
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return e;
  }
  throw new Error("expected the update to be refused");
};

beforeEach(() => {
  bookingDoc = makeDoc({ bookingStatus: "completed", isApproved: "approved", tripNote: "old", passengerSeats: 1 });
  vehicleLink = null;
  mockCounty = null;
  paidRow = null;
  jest.clearAllMocks();
  findOneAndUpdate.mockImplementation(async (_f: any, update: any) => {
    const { $inc, ...set } = update;
    return makeDoc({ ...bookingDoc.toObject(), ...set });
  });
});

describe("isClosedTrip", () => {
  it.each([
    [{ bookingStatus: "completed" }, true],
    [{ bookingStatus: "cancelled" }, true],
    [{ bookingStatus: "no-show" }, true],
    [{ bookingStatus: "pending", isApproved: "rejected" }, true],
    [{ bookingStatus: "trip-completed" }, false],
    [{ bookingStatus: "assigned", isApproved: "approved" }, false],
    [{ bookingStatus: "pending", isApproved: "pending" }, false],
  ])("%j -> %s", (trip, closed) => {
    expect(isClosedTrip(trip)).toBe(closed);
  });
});

describe("Closed trip: dispatcher", () => {
  it("may edit the notes", async () => {
    await updateBookingInDB(
      BOOKING,
      { tripNote: "Gate code 1234", internalPrivateNote: "Called rider" } as any,
      dispatcher as any,
    );
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    const set = findOneAndUpdate.mock.calls[0][1];
    expect(set.tripNote).toBe("Gate code 1234");
    expect(set.internalPrivateNote).toBe("Called rider");
    const [entry] = auditEntries();
    expect(entry.changes).toEqual(
      expect.arrayContaining([{ field: "tripNote", from: "old", to: "Gate code 1234" }]),
    );
  });

  it("a value sent unchanged is not a change", async () => {
    bookingDoc = makeDoc({ bookingStatus: "no-show", isApproved: "approved", tripNote: "old" });
    await updateBookingInDB(
      BOOKING,
      { tripNote: "new", pickupTime: "10:00", countyId: bookingDoc.countyId } as any,
      dispatcher as any,
    );
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("is refused (403) any other field, with the trip number", async () => {
    const err = await failure(
      updateBookingInDB(BOOKING, { tripNote: "x", pickupTime: "11:30 AM" } as any, dispatcher as any),
    );
    expect(err.statusCode).toBe(403);
    expect(err.message).toMatch(/#LOGISS-F6B001 is closed: dispatchers can only edit its notes/);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("can't change a cancelled or declined trip's status or driver either", async () => {
    bookingDoc = makeDoc({ bookingStatus: "cancelled", isApproved: "approved" });
    expect((await failure(updateBookingInDB(BOOKING, { bookingStatus: "pending" } as any, dispatcher as any))).statusCode).toBe(403);
    bookingDoc = makeDoc({ bookingStatus: "pending", isApproved: "rejected", driverId: undefined });
    expect((await failure(updateBookingInDB(BOOKING, { isApproved: "approved" } as any, dispatcher as any))).statusCode).toBe(403);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("a correction reason does not widen a dispatcher's rights", async () => {
    const err = await failure(
      updateBookingInDB(BOOKING, { passengerSeats: 2, correctionReason: "Billing fix" } as any, dispatcher as any),
    );
    expect(err.statusCode).toBe(403);
  });

  it("Complete manually (cancelled -> completed) works as before", async () => {
    bookingDoc = makeDoc({ bookingStatus: "cancelled", isApproved: "approved", serviceDate: "2026-12-16" });
    await expect(
      updateBookingInDB(BOOKING, { bookingStatus: "completed", driverId: DRIVER } as any, dispatcher as any),
    ).resolves.toBeTruthy();
  });
});

describe("Closed trip: administrator", () => {
  it("is refused (400) a correction without a reason", async () => {
    for (const correctionReason of [undefined, "", "   ", "abc"]) {
      const err = await failure(
        updateBookingInDB(BOOKING, { passengerSeats: 2, correctionReason } as any, admin as any),
      );
      expect(err.statusCode).toBe(400);
      expect(err.message).toMatch(/enter a reason for the correction/);
    }
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("may correct with a reason; the audit entry has who, when, every change and the reason", async () => {
    await updateBookingInDB(
      BOOKING,
      {
        passengerSeats: 2,
        driverArrivedAt: "2099-01-01 09:55:00",
        tripNote: "new",
        correctionReason: "  Billing: rider had an escort  ",
      } as any,
      admin as any,
    );
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    const set = findOneAndUpdate.mock.calls[0][1];
    // The reason is not trip data.
    expect(set.correctionReason).toBeUndefined();
    const entries = auditEntries();
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(String(entry.by)).toBe(admin.id);
    expect(entry.role).toBe("SUPER_ADMIN");
    expect(entry.at).toBeInstanceOf(Date);
    expect(entry.reason).toBe("Billing: rider had an escort");
    expect(entry.summary).toMatch(/^Closed trip corrected by an administrator/);
    expect(entry.changes).toEqual(
      expect.arrayContaining([
        { field: "passengerSeats", from: 1, to: 2 },
        { field: "tripNote", from: "old", to: "new" },
        { field: "driverArrivedAt", from: undefined, to: "2099-01-01 09:55:00" },
      ]),
    );
    const log = createSystemLog.mock.calls[0][0] as any;
    expect(log.metadata.correctionReason).toBe("Billing: rider had an escort");
  });

  it("may edit only notes without a reason", async () => {
    await updateBookingInDB(BOOKING, { internalPrivateNote: "ok" } as any, admin as any);
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(auditEntries()[0].reason).toBeUndefined();
  });
});

describe("Open trip: unchanged", () => {
  it("a dispatcher edits any field without a reason", async () => {
    bookingDoc = makeDoc({ bookingStatus: "assigned", isApproved: "approved", passengerSeats: 1 });
    await updateBookingInDB(BOOKING, { passengerSeats: 2 } as any, dispatcher as any);
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    await settle();
  });

  it("assertClosedTripEdit returns null for an open trip", () => {
    expect(assertClosedTripEdit({ bookingStatus: "in-progress" }, { pickupTime: "x" }, "DISPATCHER", undefined)).toBeNull();
  });
});

// QA 23 Dec retest (P1): "Complete manually" on a no-show (and cancelled)
// trip. The completed path only collected the co-pay of a dropped-off trip,
// so handlePayment refused a cancelled / no-show trip ("Co-pay can be
// collected only after ..."). The dashboard request is mirrored here: status
// completed with the places and driver as saved.
describe("Complete manually (cancelled / no-show -> completed)", () => {
  const { handlePayment } = jest.requireMock("../../src/app/modules/booking/booking.copay");
  const manualPayload = () =>
    ({
      bookingStatus: "completed",
      pickupLocation: [-77.5, 37.4],
      dropOffLocation: [-77.4, 37.5],
      driverId: DRIVER,
    }) as any;

  it.each(["no-show", "cancelled"])(
    "%s: dispatcher and admin complete it; without a saved quote the fare is kept, no charge",
    async (status) => {
      for (const actor of [dispatcher, admin]) {
        jest.clearAllMocks();
        bookingDoc = makeDoc({
          bookingStatus: status,
          isApproved: "approved",
          serviceDate: "2026-12-16",
          passengerCoPay: 0,
          totalPrice: 0,
          organizationContribution: 0,
          paymentStatus: "paid",
        });
        await updateBookingInDB(BOOKING, manualPayload(), actor as any);
        expect(handlePayment).not.toHaveBeenCalled();
        expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
        const [filter, set] = findOneAndUpdate.mock.calls[0];
        expect(filter).toEqual({ _id: BOOKING, bookingStatus: status });
        expect(set.bookingStatus).toBe("completed");
        expect(set.driverDropOffAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        for (const key of ["passengerCoPay", "totalPrice", "organizationContribution", "paymentStatus"]) {
          expect(set[key]).toBeUndefined();
        }
        // Places sent as saved are not a route change.
        expect(set.pickupLocation).toBeUndefined();
        expect(auditEntries()[0].changes).toEqual(
          expect.arrayContaining([{ field: "bookingStatus", from: status, to: "completed" }]),
        );
      }
    },
  );

  // QA 24 Dec 2026 #1 (EB4DEC, 29B994): completed after a no-show, still $0.00.
  const QUOTE = { totalPrice: 47.38, passengerCoPay: 10, organizationContribution: 37.38, recordedAt: new Date() };
  const noShow = (over: any = {}) =>
    makeDoc({
      bookingStatus: "no-show", isApproved: "approved", serviceDate: "2026-12-16", paymentStatus: "paid",
      totalPrice: 0, passengerCoPay: 0, organizationContribution: 0, originalQuote: QUOTE, ...over,
    });

  it("the saved quote comes back, the co-pay is owed and no card is charged", async () => {
    bookingDoc = noShow();
    await updateBookingInDB(BOOKING, manualPayload(), dispatcher as any);
    expect(findOneAndUpdate.mock.calls[0][1]).toMatchObject({
      bookingStatus: "completed", totalPrice: 47.38, passengerCoPay: 10,
      organizationContribution: 37.38, paymentStatus: "pending",
    });
    expect(handlePayment).not.toHaveBeenCalled();
    expect(auditEntries()[0].changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "totalPrice" })]),
    );
  });

  it("the note typed in the dialog goes on the audit entry", async () => {
    bookingDoc = noShow();
    await updateBookingInDB(BOOKING, { ...manualPayload(), note: "Rider was driven after all" }, dispatcher as any);
    expect(auditEntries()[0].note).toBe("Rider was driven after all");
  });

  it.each([[10, "paid"], [5, "pending"]])("$%s already collected: payment is %s", async (price, status) => {
    paidRow = { price };
    bookingDoc = noShow();
    await updateBookingInDB(BOOKING, manualPayload(), dispatcher as any);
    expect(findOneAndUpdate.mock.calls[0][1].paymentStatus).toBe(status);
  });

  it("no driver, or a future date: refused (400) with the trip number", async () => {
    bookingDoc = noShow({ driverId: null });
    const noDriver = await failure(updateBookingInDB(BOOKING, { bookingStatus: "completed" } as any, admin as any));
    expect([noDriver.statusCode, noDriver.message]).toEqual([400, expect.stringMatching(/^#LOGISS-F6B001 has no driver/)]);
    bookingDoc = noShow({ serviceDate: "2099-01-01" });
    const future = await failure(updateBookingInDB(BOOKING, manualPayload(), admin as any));
    expect([future.statusCode, future.message]).toEqual([400, expect.stringMatching(/^#LOGISS-F6B001 is scheduled for a future date/)]);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("keeps a drop-off time the trip already has", async () => {
    bookingDoc = makeDoc({ bookingStatus: "no-show", isApproved: "approved", serviceDate: "2026-12-16", driverDropOffAt: "2026-12-16 10:40:00" });
    await updateBookingInDB(BOOKING, manualPayload(), dispatcher as any);
    expect(findOneAndUpdate.mock.calls[0][1].driverDropOffAt).toBeUndefined();
  });

  it("an off-duty driver on a past trip does not block it (the trip already happened)", async () => {
    isDriverOnDuty.mockResolvedValueOnce(false);
    bookingDoc = makeDoc({ bookingStatus: "no-show", isApproved: "approved", serviceDate: "2026-12-16" });
    await expect(updateBookingInDB(BOOKING, manualPayload(), dispatcher as any)).resolves.toBeTruthy();
  });

  it("a declined trip is refused (400) with the trip number, also for an admin with a reason", async () => {
    for (const actor of [dispatcher, admin]) {
      bookingDoc = makeDoc({ bookingStatus: "cancelled", isApproved: "rejected", driverId: undefined });
      const err = await failure(
        updateBookingInDB(BOOKING, { bookingStatus: "completed", correctionReason: "Rider rode after all" } as any, actor as any),
      );
      expect(err.statusCode).toBe(400);
      expect(err.message).toBe("#LOGISS-F6B001 was declined, so it can't be completed.");
    }
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(handlePayment).not.toHaveBeenCalled();
  });

  it("an already completed trip is refused (400) with the trip number", async () => {
    bookingDoc = makeDoc({ bookingStatus: "completed", isApproved: "approved", paymentStatus: "paid" });
    const err = await failure(updateBookingInDB(BOOKING, { bookingStatus: "completed" } as any, admin as any));
    expect(err.statusCode).toBe(400);
    expect(err.message).toBe("#LOGISS-F6B001 is already completed.");
    expect(handlePayment).not.toHaveBeenCalled();
  });

  it("changing the driver while completing is a correction (dispatcher 403)", async () => {
    bookingDoc = makeDoc({ bookingStatus: "no-show", isApproved: "approved", serviceDate: "2026-12-16" });
    const err = await failure(
      updateBookingInDB(BOOKING, { ...manualPayload(), driverId: OTHER_DRIVER }, dispatcher as any),
    );
    expect(err.statusCode).toBe(403);
  });
});

// VERIFY: the Trip History table's inline editors (times, status, driver)
// send PATCH /booking/:id like the panel, so the same closed-trip rule holds.
// Bodies below are what the dashboard sends for each inline editor.
describe("Closed trip: Trip History inline editors", () => {
  const INLINE_BODIES: [string, Record<string, unknown>][] = [
    ["pickup time", { pickupTime: "09:15 AM" }],
    ["appointment time", { appointmentTime: "12:00 PM" }],
    ["driver arrived", { driverArrivedAt: "2026-12-16 09:58:00" }],
    ["driver picked up", { driverPicupAt: "2026-12-16 10:02:00" }],
    ["driver dropped off", { driverDropOffAt: "2026-12-16 10:40:00" }],
    ["status", { bookingStatus: "assigned" }],
    ["status back to pending", { bookingStatus: "pending" }],
    ["assign driver", { driverId: OTHER_DRIVER, bookingStatus: "assigned" }],
    ["unassign driver", { driverId: "" }],
  ];

  it.each(INLINE_BODIES)("dispatcher: %s is refused (403) with the trip number", async (_name, body) => {
    for (const status of ["completed", "cancelled", "no-show"]) {
      bookingDoc = makeDoc({ bookingStatus: status, isApproved: "approved" });
      const err = await failure(updateBookingInDB(BOOKING, { ...body } as any, dispatcher as any));
      expect(err.statusCode).toBe(403);
      expect(err.message).toMatch(/^#LOGISS-F6B001 is closed: dispatchers can only edit its notes/);
    }
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each(INLINE_BODIES)("admin: %s without a reason (or under 5 characters) is refused (400)", async (_name, body) => {
    for (const correctionReason of [undefined, "abcd"]) {
      bookingDoc = makeDoc({ bookingStatus: "cancelled", isApproved: "approved" });
      const err = await failure(
        updateBookingInDB(BOOKING, { ...body, correctionReason } as any, admin as any),
      );
      expect(err.statusCode).toBe(400);
      expect(err.message).toMatch(/^#LOGISS-F6B001 is closed: enter a reason for the correction \(at least 5 characters\)/);
    }
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("the inline notes stay editable for a dispatcher", async () => {
    bookingDoc = makeDoc({ bookingStatus: "no-show", isApproved: "approved" });
    await updateBookingInDB(BOOKING, { tripNote: "Side door" } as any, dispatcher as any);
    await updateBookingInDB(BOOKING, { internalPrivateNote: "Called" } as any, dispatcher as any);
    expect(findOneAndUpdate).toHaveBeenCalledTimes(2);
  });
});

// QA 24 Dec 2026: changing only the time of an assigned trip onto another trip
// of the same driver was saved without asking why.
describe("Moving an assigned trip onto the driver's other trip", () => {
  const other = { _id: "64b7f0c2a1b2c3d4e5f6b0ff", pickupTime: "01:30 PM", serviceDate: "2099-01-01" };
  const open = () =>
    makeDoc({ isApproved: "approved", pickupTime: "10:00 AM", appointmentTime: "05:00 PM" });
  beforeEach(() => {
    bookingDoc = open();
    bookingFind.mockImplementation(() => makeQuery([other]));
  });
  afterEach(() => bookingFind.mockImplementation(() => makeQuery([])));

  it("is refused (409) without a reason", async () => {
    const err = await failure(updateBookingInDB(BOOKING, { pickupTime: "01:00 PM" } as any, dispatcher as any));
    expect(err.statusCode).toBe(409);
    expect(err.message).toMatch(/^Hasib Rahmani already has trip #.* Enter a reason to save anyway\.$/);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("is saved with a reason, which goes on the audit entry", async () => {
    await updateBookingInDB(
      BOOKING,
      { pickupTime: "01:00 PM", assignOverrideReason: "Same address, one stop" } as any,
      dispatcher as any,
    );
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(auditEntries()[0]).toMatchObject({
      reason: "Same address, one stop",
      note: expect.stringMatching(/^Time changed anyway: /),
    });
  });

  it("does not ask when nothing clashes, the time is the same, or another field is edited", async () => {
    for (const body of [{ pickupTime: "11:00 AM" }, { pickupTime: "10:00" }, { tripNote: "Side door" }]) {
      findOneAndUpdate.mockClear();
      bookingDoc = open();
      await updateBookingInDB(BOOKING, body as any, dispatcher as any);
      expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    }
  });

  it("does not stop a cancel", async () => {
    await updateBookingInDB(BOOKING, { bookingStatus: "cancelled", pickupTime: "01:00 PM" } as any, admin as any);
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
  });
});
