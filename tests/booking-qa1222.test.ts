// QA retest 2026-12-22 (backend booking data): assignSeq, vehicle only when
// assigned, staff-chosen pickup kept + late warning, trip number on the create
// response, cancel note, cancel / no-show rules in the cancel preview.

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
jest.mock("../src/redis/redis.service", () => ({ redisService: {} }));

import { createBookingIntoDB } from "../src/app/modules/booking/booking.create.service";
import {
  getCancelPreviewFromDB,
  updateBookingInDB,
} from "../src/app/modules/booking/booking.update.service";
import { presentBookingForViewer } from "../src/app/modules/booking/booking.presenter";
import {
  latePickupWarning,
  resolvePickupTimeSource,
} from "../src/app/modules/booking/booking.pickupTime";
import { describeCancelRules } from "../src/app/modules/booking/booking.cancelRules";
const { tripReasonBlockedMessage } = jest.requireActual(
  "../src/app/modules/booking/booking.contractRules",
);

const lastUpdate = () => (findOneAndUpdate.mock.calls.slice(-1)[0] as any[])[1];

beforeEach(() => {
  bookingDoc = makeDoc();
  vehicleLink = null;
  mockCounty = null;
  jest.clearAllMocks();
  findOneAndUpdate.mockImplementation(async (_f: any, update: any) => {
    const { $inc, ...set } = update;
    const doc = makeDoc({ ...bookingDoc.toObject(), ...set });
    if ($inc?.assignSeq) doc.assignSeq = (bookingDoc.assignSeq ?? 0) + $inc.assignSeq;
    return doc;
  });
});

describe("assignSeq", () => {
  it("goes up by 1 on assign, reassign and unassign (and not on other edits)", async () => {
    vehicleLink = { vehicleId: VEHICLE };
    bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "confirmed", assignSeq: 0 });
    const assigned: any = await updateBookingInDB(BOOKING, { driverId: DRIVER } as any, admin as any);
    expect(lastUpdate().$inc).toEqual({ assignSeq: 1 });
    expect(assigned.assignSeq).toBe(1);

    bookingDoc = makeDoc({ driverId: DRIVER, assignSeq: 1 });
    await updateBookingInDB(BOOKING, { driverId: OTHER_DRIVER } as any, admin as any);
    expect(lastUpdate().$inc).toEqual({ assignSeq: 1 });

    bookingDoc = makeDoc({ driverId: OTHER_DRIVER, assignSeq: 2 });
    const unassigned: any = await updateBookingInDB(BOOKING, { driverId: null } as any, admin as any);
    expect(lastUpdate().$inc).toEqual({ assignSeq: 1 });
    expect(unassigned.assignSeq).toBe(3);

    bookingDoc = makeDoc({ driverId: DRIVER, assignSeq: 3 });
    await updateBookingInDB(BOOKING, { tripNote: "gate code 12" } as any, admin as any);
    expect(lastUpdate().$inc).toBeUndefined();
    // Same driver sent again: not a new assignment.
    await updateBookingInDB(BOOKING, { driverId: DRIVER } as any, admin as any);
    expect(lastUpdate().$inc).toBeUndefined();
  });

  it("old bookings without the field read as 0", () => {
    expect((presentBookingForViewer({ _id: BOOKING } as any, "SUPER_ADMIN") as any).assignSeq).toBe(0);
  });
});

describe("vehicle only when really assigned", () => {
  it("is null when the trip has no driver, even if an old copy is stored", () => {
    const out: any = presentBookingForViewer(
      { _id: BOOKING, driverId: null, vehicle: { make: "Ford", model: "Transit", plate: "X" } } as any,
      "USER",
    );
    expect(out.vehicle).toBeNull();
  });

  it("is null when the driver has no vehicle (no placeholder)", async () => {
    bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "confirmed" });
    const out: any = await updateBookingInDB(BOOKING, { driverId: DRIVER, assignOverrideReason: "only driver nearby" } as any, admin as any);
    expect(lastUpdate()).toMatchObject({ vehicleId: null, vehicle: null });
    expect(out.vehicle).toBeNull();
  });

  it("assign copies the driver's vehicle; unassign clears it", async () => {
    vehicleLink = { vehicleId: VEHICLE };
    bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "confirmed" });
    const out: any = await updateBookingInDB(BOOKING, { driverId: DRIVER } as any, admin as any);
    expect(out.vehicle).toEqual({ make: "Toyota", model: "Sienna", color: null, plate: "ABC123" });

    bookingDoc = makeDoc({ driverId: DRIVER, vehicleId: VEHICLE, vehicle: out.vehicle });
    const after: any = await updateBookingInDB(BOOKING, { driverId: null } as any, admin as any);
    expect(lastUpdate()).toMatchObject({ driverId: null, vehicleId: null, vehicle: null, bookingStatus: "confirmed" });
    // Back to waiting for a driver: not a driver arrival (no arrival stamp / co-pay charge).
    expect(lastUpdate().driverArrivedAt).toBeUndefined();
    expect(after.vehicle).toBeNull();
  });
});

describe("staff-chosen pickup times", () => {
  it("source: explicit value wins, else compared with the suggestion, else kept", () => {
    expect(resolvePickupTimeSource({ pickupTimeSource: "manual" })).toBe("manual");
    expect(resolvePickupTimeSource({ suggestedPickupTime: "9:06 AM", pickupTime: "09:06" })).toBe("suggested");
    expect(resolvePickupTimeSource({ suggestedPickupTime: "9:06 AM", pickupTime: "8:45 AM" })).toBe("manual");
    expect(resolvePickupTimeSource({ pickupTime: "8:45 AM", current: "manual" })).toBe("manual");
    expect(resolvePickupTimeSource({ pickupTime: "8:45 AM" })).toBe("suggested");
  });

  it("late warning sentence", () => {
    expect(
      latePickupWarning({ pickupTime: "9:06 AM", appointmentTime: "9:33 AM", routeMinutes: 25, bufferMinutes: 5 }),
    ).toBe("Pickup 9:06 AM may arrive late for the 9:33 AM appointment.");
    expect(
      latePickupWarning({ pickupTime: "9:00 AM", appointmentTime: "9:33 AM", routeMinutes: 25, bufferMinutes: 5 }),
    ).toBeNull();
  });

  it("a route change keeps a manual pickup and warns when it is now late", async () => {
    mockCounty = { programRules: { arrivalBufferMinutes: 5 }, timezone: "America/New_York" };
    bookingDoc = makeDoc({ pickupTime: "9:06 AM", appointmentTime: "9:33 AM", pickupTimeSource: "manual" });
    const warnings: string[] = [];
    const out: any = await updateBookingInDB(
      BOOKING,
      { dropOffLocation: [-77.3, 37.6], routeDurationMinutes: 25 } as any,
      admin as any,
      warnings,
    );
    const update = lastUpdate();
    expect(update.pickupTime).toBeUndefined();
    expect(update.routeDurationMinutes).toBeUndefined();
    expect(out.pickupTime).toBe("9:06 AM");
    expect(out.pickupTimeSource).toBe("manual");
    expect(warnings).toEqual(["Pickup 9:06 AM may arrive late for the 9:33 AM appointment."]);
  });

  it("staff typing a time other than the suggestion marks it manual", async () => {
    bookingDoc = makeDoc({ bookingStatus: "confirmed", driverId: undefined });
    await updateBookingInDB(
      BOOKING,
      { pickupTime: "8:30 AM", suggestedPickupTime: "8:50 AM" } as any,
      admin as any,
    );
    expect(lastUpdate()).toMatchObject({ pickupTime: "8:30 AM", pickupTimeSource: "manual" });
    expect(lastUpdate().suggestedPickupTime).toBeUndefined();
  });
});

describe("assign warnings", () => {
  it("off-duty driver assigned ahead of time: allowed, with a plain warning", async () => {
    vehicleLink = { vehicleId: VEHICLE };
    isDriverOnDuty.mockResolvedValueOnce(false);
    bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "confirmed" });
    const warnings: string[] = [];
    await updateBookingInDB(BOOKING, { driverId: DRIVER } as any, admin as any, warnings);
    expect(warnings).toContain("Hasib Rahmani is off duty.");
  });

  it("overlapping trip of the same driver", async () => {
    bookingFind.mockReturnValueOnce(makeQuery([{ _id: "64b7f0c2a1b2c3d4e5abcdef", pickupTime: "10:30" }]));
    bookingDoc = makeDoc({ driverId: undefined, bookingStatus: "confirmed" });
    const warnings: string[] = [];
    await updateBookingInDB(BOOKING, { driverId: DRIVER, assignOverrideReason: "only driver nearby" } as any, admin as any, warnings);
    expect(warnings).toContain(
      "Hasib Rahmani already has trip #LOGISS-ABCDEF at 10:30 AM, less than an hour from this pickup.",
    );
  });
});

describe("trip number and labelled times on the create response", () => {
  const body = (over: any = {}) =>
    ({
      pickupLocation: [1, 1],
      dropOffLocation: [2, 2],
      mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d001",
      tripType: "one-way",
      tripReason: "Medical",
      passengerSeats: 1,
      serviceDate: "2099-01-01",
      appointmentTime: "11:00 AM",
      pickupTime: "10:00 AM",
      ...over,
    }) as any;

  it("rider's Booking Submitted data carries tripNumber, pickupTime, appointmentTime", async () => {
    const out: any = await createBookingIntoDB({ id: RIDER, role: "USER" } as any, body());
    expect(out.tripNumber).toBe("LOGISS-F6B001");
    expect(out.pickupTime).toBe("10:00 AM");
    expect(out.appointmentTime).toBe("11:00 AM");
    expect(out.pickupTimeSource).toBe("suggested");
    expect(out.vehicle).toBeNull();
  });

  it("staff booking with a driver: assignSeq 1 and the driver's vehicle", async () => {
    vehicleLink = { vehicleId: VEHICLE };
    const out: any = await createBookingIntoDB(admin as any, body({ userId: RIDER, driverId: DRIVER }));
    expect(bookingCreate.mock.calls[0][0]).toMatchObject({ assignSeq: 1, vehicleId: VEHICLE });
    expect(out.vehicle).toMatchObject({ make: "Toyota", plate: "ABC123" });
  });
});

describe("booking with a driver who has a conflict (QA 23 Dec 2026)", () => {
  const body = (over: any = {}) =>
    ({
      userId: RIDER, driverId: DRIVER, pickupLocation: [1, 1], dropOffLocation: [2, 2],
      mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d001", tripType: "one-way", tripReason: "Medical",
      passengerSeats: 1, serviceDate: "2099-01-01", appointmentTime: "11:00 AM", pickupTime: "10:00 AM", ...over,
    }) as any;
  const other = (serviceDate: string, pickupTime: string) =>
    bookingFind.mockReturnValueOnce(makeQuery([{ _id: "64b7f0c2a1b2c3d4e5abcdef", serviceDate, pickupTime }]));
  beforeEach(() => (vehicleLink = { vehicleId: VEHICLE }));

  it("is refused without a reason, nothing created", async () => {
    other("2099-01-01", "10:30 AM");
    await expect(createBookingIntoDB(admin as any, body())).rejects.toMatchObject({ statusCode: 409 });
    expect(bookingCreate).not.toHaveBeenCalled();
  });
  it("is created with one, and the reason is in the audit trail", async () => {
    other("2099-01-01", "10:30 AM");
    await createBookingIntoDB(admin as any, body({ assignOverrideReason: "rider asked", copayHold: { status: "held" }, gpsMileageNote: "x" }));
    const saved = bookingCreate.mock.calls[0][0];
    expect(saved.auditTrail).toHaveLength(2);
    expect(saved.auditTrail[1]).toMatchObject({ reason: "rider asked", note: expect.stringMatching(/ABCDEF/) });
    for (const key of ["assignOverrideReason", "copayHold", "gpsMileageNote"]) expect(saved).not.toHaveProperty(key);
  });
  it("a later day of a recurring booking counts; another day at the same time does not", async () => {
    const weekly = { recurringBooking: true, selectedDate: ["thursday"], endDate: "2099-01-20" };
    other("2099-01-08", "10:30 AM");
    await expect(createBookingIntoDB(admin as any, body(weekly))).rejects.toMatchObject({ statusCode: 409 });
    other("2099-01-09", "10:30 AM");
    await createBookingIntoDB(admin as any, body());
    expect(bookingCreate).toHaveBeenCalledTimes(1);
  });
});

describe("cancel / no-show note", () => {
  it("is trimmed and saved on the cancel audit entry and the System Log", async () => {
    const warnings: string[] = [];
    await updateBookingInDB(
      BOOKING,
      { bookingStatus: "cancelled", note: "  Rider called, feeling unwell  " } as any,
      admin as any,
      warnings,
    );
    expect(lastUpdate().note).toBeUndefined();
    const entries = bookingUpdateMany.mock.calls.map((c: any[]) => c[1]?.$push?.auditTrail).filter(Boolean);
    expect(entries.some((e: any) => e.note === "Rider called, feeling unwell")).toBe(true);
    const log = createSystemLog.mock.calls.slice(-1)[0][0] as any;
    expect(log.metadata).toEqual({ note: "Rider called, feeling unwell" });
    expect(log.description).toMatch(/Note: Rider called, feeling unwell$/);
  });

  it("is ignored when the trip is not being cancelled / marked no-show", async () => {
    await updateBookingInDB(BOOKING, { tripNote: "x", note: "hello" } as any, admin as any);
    const entries = bookingUpdateMany.mock.calls.map((c: any[]) => c[1]?.$push?.auditTrail).filter(Boolean);
    expect(entries.every((e: any) => e.note === undefined)).toBe(true);
  });
});

describe("cancel preview rules", () => {
  it("lists cancel and no-show rules separately, in plain sentences", async () => {
    mockCounty = {
      name: "Chesterfield",
      timezone: "America/New_York",
      cancellationNoShow: {
        freeCancellationWindowHours: 2,
        lateCancellationPassenger: 5,
        lateCancellationFundingSource: 25,
        noShowPassenger: 10,
        noShowFundingSource: 30,
      },
    };
    bookingDoc = makeDoc({ bookingStatus: "confirmed", countyId: COUNTY });
    const preview: any = await getCancelPreviewFromDB(BOOKING, admin as any);
    expect(preview.cancel).toBeDefined();
    expect(preview.noShow).toBeDefined();
    expect(preview.rules).toEqual({
      cancel: [
        "Cancelling at least 2 hours before pickup is free.",
        "Cancelling later than that: the rider pays $5.00 and Chesterfield pays $25.00.",
      ],
      noShow: [
        "No-show (the driver arrived and the rider did not come): the rider pays $10.00 and Chesterfield pays $30.00.",
        "The no-show charge applies whenever the trip is marked as a no-show, however early it was booked.",
      ],
    });
  });

  it("no settings / who-pays outcome", () => {
    expect(describeCancelRules({ fees: null, fundingSourceName: "Henrico" }).noShow[0]).toBe(
      "No no-show charges are set up for Henrico. A no-show keeps the trip's quoted fare.",
    );
    expect(
      describeCancelRules({
        fees: { noShowPassenger: 10, noShowFundingSource: 30 },
        noShowOutcome: "passenger_only",
      }).noShow[0],
    ).toMatch(/the rider pays \$10\.00; the Funding Source is not charged\.$/);
  });
});

describe("personal-trip block message", () => {
  it("names the county and says what to do", () => {
    expect(tripReasonBlockedMessage("Personal", "outside", "Chesterfield", ["Medical", "Work"])).toBe(
      "Personal trips are only available inside Chesterfield County. Choose a Medical or Work trip, or keep the pickup and drop-off inside Chesterfield County.",
    );
  });
});
