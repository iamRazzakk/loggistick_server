// QA 23 Dec 2026 round 8: P0 (edit-form fields saved / never silently lost) and P1
// (fare lines on the audit entry of any edit). Mocks copied from closed-trip-fare.test.ts.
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
const MOB_AMB = "64b7f0c2a1b2c3d4e5f6d001";
const MOB_WC = "64b7f0c2a1b2c3d4e5f6d002";
const MOBILITY_NAMES: Record<string, string> = { [MOB_AMB]: "Ambulatory", [MOB_WC]: "Wheelchair" };
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: { findById: () => makeQuery(mockCounty) },
  Mobility: {
    find: (f: any) =>
      makeQuery(
        (f?._id?.$in ?? []).map((id: string) => ({ _id: id, name: MOBILITY_NAMES[id] })),
      ),
  },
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
import { unsavedWarning } from "../../src/app/modules/booking/booking.unsavedFields";

const auditEntries = () =>
  bookingUpdateMany.mock.calls.map((c: any[]) => c[1]?.$push?.auditTrail).filter(Boolean);
const savedSet = () => findOneAndUpdate.mock.calls[0][1];
const changeOf = (entry: any, field: string) =>
  (entry?.changes ?? []).find((c: any) => c.field === field);
const flush = () => new Promise((r) => setImmediate(r));

const openTrip = (over: any = {}) =>
  makeDoc({
    bookingStatus: "confirmed",
    isApproved: "approved",
    mobilityRequirements: MOB_AMB,
    tripType: "one-way",
    tripReason: "Medical",
    passengerSeats: 1,
    passengerCoPay: 10,
    organizationContribution: 29.16,
    totalPrice: 39.16,
    paymentStatus: "pending",
    ...over,
  });

beforeEach(() => {
  vehicleLink = null;
  mockCounty = null;
  jest.clearAllMocks();
  findOneAndUpdate.mockImplementation(async (_f: any, update: any) => {
    const { $inc, ...set } = update;
    return makeDoc({ ...bookingDoc.toObject(), ...set });
  });
});

describe("QA round 8 P0: mobility change on an open trip is saved", () => {
  it("LOGISS-29B994: Ambulatory -> Wheelchair is saved, re-priced and audited by name", async () => {
    bookingDoc = openTrip();
    (getTripPrice as jest.Mock).mockResolvedValueOnce({
      zone: "inside",
      billingMileage: 3,
      fundingSourceCharge: 44.16,
      organizationContribution: 44.16,
      passengerCoPay: 10,
      totalPrice: 54.16,
      legs: [],
    });
    const warnings: string[] = [];
    const report: { ignoredFields?: string[] } = {};
    await updateBookingInDB(
      BOOKING,
      { mobilityRequirements: MOB_WC } as any,
      admin as any,
      warnings,
      report,
    );
    expect(savedSet().mobilityRequirements).toBe(MOB_WC);
    expect(getTripPrice).toHaveBeenCalledWith(
      expect.objectContaining({ mobilityRequirements: MOB_WC }),
    );
    expect(savedSet().totalPrice).toBe(54.16);
    const [entry] = auditEntries();
    expect(changeOf(entry, "mobilityRequirements")).toEqual({
      field: "mobilityRequirements",
      from: "Ambulatory",
      to: "Wheelchair",
    });
    expect(changeOf(entry, "totalPrice")).toEqual({ field: "totalPrice", from: 39.16, to: 54.16 });
    expect(report.ignoredFields).toBeUndefined();
    expect(warnings).toEqual([]);
    await flush();
  });
});

describe("QA round 8 P0: every edit-form field the dashboard sends is saved", () => {
  // What mapPatchToApiPayload sends for each Edit Details field.
  const FIELDS: [string, any][] = [
    ["serviceDate", "2099-01-02"],
    ["pickupTime", "09:15 AM"],
    ["appointmentTime", "11:30 AM"],
    ["returnTime", "02:00 PM"],
    ["tripType", "round-trip"],
    ["tripReason", "Dialysis"],
    ["passengerSeats", 2],
    ["programContext", "Medicaid waiver"],
    ["tripNote", "Ring bell twice"],
    ["internalPrivateNote", "Called daughter"],
    ["mobilityRequirements", MOB_WC],
    ["pickupLocation", [-77.6, 37.3]],
    ["dropOffLocation", [-77.3, 37.6]],
    ["stopAddress", [-77.45, 37.45]],
    ["pickupAddress", "1 Main St, Richmond, VA"],
    ["dropOffAddress", "2 Oak Ave, Richmond, VA"],
    ["stopAddressText", "3 Elm Rd, Richmond, VA"],
  ];
  it.each(FIELDS)("%s is stored and not reported as ignored", async (field, value) => {
    bookingDoc = openTrip();
    const report: { ignoredFields?: string[] } = {};
    const warnings: string[] = [];
    await updateBookingInDB(BOOKING, { [field]: value } as any, admin as any, warnings, report);
    expect(savedSet()[field]).toEqual(value);
    expect(report.ignoredFields).toBeUndefined();
    expect(warnings).toEqual([]);
    await flush();
  });

  it("driverId (assign) is stored", async () => {
    bookingDoc = openTrip({ driverId: undefined });
    await updateBookingInDB(BOOKING, { driverId: OTHER_DRIVER, assignOverrideReason: "only driver nearby" } as any, admin as any);
    expect(String(savedSet().driverId)).toBe(OTHER_DRIVER);
    await flush();
  });
});

describe("QA round 8 P0: a requested change that was not saved is reported", () => {
  it("a round-trip leg's trip type is dropped by the server: ignoredFields + one warning", async () => {
    bookingDoc = openTrip({ legRole: "outbound", tripType: "one-way" });
    const warnings: string[] = [];
    const report: { ignoredFields?: string[] } = {};
    await updateBookingInDB(
      BOOKING,
      { tripType: "round-trip", tripNote: "ok" } as any,
      admin as any,
      warnings,
      report,
    );
    expect(report.ignoredFields).toEqual(["tripType"]);
    expect(warnings).toEqual(["Trip type was not saved."]);
    await flush();
  });

  it("a value the database did not keep is reported", async () => {
    bookingDoc = openTrip();
    findOneAndUpdate.mockImplementationOnce(async () => bookingDoc);
    const report: { ignoredFields?: string[] } = {};
    const warnings: string[] = [];
    await updateBookingInDB(
      BOOKING,
      { mobilityRequirements: MOB_WC, passengerSeats: 3 } as any,
      admin as any,
      warnings,
      report,
    );
    expect(report.ignoredFields).toEqual(["mobilityRequirements", "passengerSeats"]);
    expect(warnings).toContain("Mobility and Passengers were not saved.");
    await flush();
  });

  it("unsavedWarning wording", () => {
    expect(unsavedWarning([])).toBeNull();
    expect(unsavedWarning(["tripReason", "passengerSeats", "mobilityRequirements"])).toBe(
      "Trip reason, Passengers and Mobility were not saved.",
    );
  });
});

describe("QA round 8 P1: fare changes are on the audit entry of any edit", () => {
  it("LOGISS-29B994: drop-off change on an open trip lists copay, payer charge and total", async () => {
    bookingDoc = openTrip({ passengerCoPay: 10, organizationContribution: 29.16, totalPrice: 39.16 });
    (getTripPrice as jest.Mock).mockResolvedValueOnce({
      zone: "inside",
      billingMileage: 2,
      fundingSourceCharge: 19.97,
      organizationContribution: 19.97,
      passengerCoPay: 10,
      totalPrice: 29.97,
      legs: [],
    });
    await updateBookingInDB(
      BOOKING,
      { dropOffLocation: [-77.3, 37.6], dropOffAddress: "2 Oak Ave" } as any,
      dispatcher as any,
    );
    const [entry] = auditEntries();
    expect(entry.changes).toEqual(
      expect.arrayContaining([
        { field: "organizationContribution", from: 29.16, to: 19.97 },
        { field: "totalPrice", from: 39.16, to: 29.97 },
      ]),
    );
    // The copay did not change: no line for it.
    expect(changeOf(entry, "passengerCoPay")).toBeUndefined();
    await flush();
  });

  it("a copay change is listed too", async () => {
    bookingDoc = openTrip({ passengerCoPay: 0, organizationContribution: 20, totalPrice: 20 });
    await updateBookingInDB(BOOKING, { pickupLocation: [-77.6, 37.3] } as any, dispatcher as any);
    const [entry] = auditEntries();
    expect(entry.changes).toEqual(
      expect.arrayContaining([
        { field: "passengerCoPay", from: 0, to: 2 },
        { field: "organizationContribution", from: 20, to: 10 },
        { field: "totalPrice", from: 20, to: 12 },
      ]),
    );
    await flush();
  });

  it("an edit that does not change the fare adds no fare lines", async () => {
    bookingDoc = openTrip();
    await updateBookingInDB(BOOKING, { tripNote: "Gate code 1234" } as any, dispatcher as any);
    const [entry] = auditEntries();
    for (const f of ["passengerCoPay", "organizationContribution", "totalPrice"]) {
      expect(changeOf(entry, f)).toBeUndefined();
    }
    await flush();
  });
});

describe("QA round 8 P0: mobility on a closed trip", () => {
  const completedPaid = () =>
    openTrip({
      bookingStatus: "completed",
      passengerCoPay: 10,
      organizationContribution: 37.38,
      totalPrice: 47.38,
      paymentStatus: "paid",
    });

  it("admin correction: mobility saved, fare and payment unchanged, audit by name", async () => {
    bookingDoc = completedPaid();
    const report: { ignoredFields?: string[] } = {};
    await updateBookingInDB(
      BOOKING,
      { mobilityRequirements: MOB_WC, correctionReason: "Rider uses a wheelchair" } as any,
      admin as any,
      [],
      report,
    );
    expect(getTripPrice).not.toHaveBeenCalled();
    const set = savedSet();
    expect(set.mobilityRequirements).toBe(MOB_WC);
    for (const k of ["passengerCoPay", "organizationContribution", "totalPrice", "paymentStatus"]) {
      expect(set).not.toHaveProperty(k);
    }
    const [entry] = auditEntries();
    expect(changeOf(entry, "mobilityRequirements")).toEqual({
      field: "mobilityRequirements",
      from: "Ambulatory",
      to: "Wheelchair",
    });
    expect(entry.reason).toBe("Rider uses a wheelchair");
    expect(report.ignoredFields).toBeUndefined();
    await flush();
  });

  it("dispatcher: refused (403), nothing saved", async () => {
    bookingDoc = completedPaid();
    await expect(
      updateBookingInDB(BOOKING, { mobilityRequirements: MOB_WC } as any, dispatcher as any),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });
});
