// QA retest 2026-12-22: bulk assign also counts up assignSeq and copies the
// driver's vehicle (same as a single assign).

const makeQuery = (result: any) => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate", "lean"]) {
    q[name] = () => q;
  }
  q.exec = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  return q;
};

const DRIVER = "64b7f0c2a1b2c3d4e5f60003";
const BOOKING = "64b7f0c2a1b2c3d4e5f6b001";
const VEHICLE = "64b7f0c2a1b2c3d4e5f6e001";

const trip = (id: string, pickupTime: string) => ({ _id: id, serviceDate: "2099-01-01", pickupTime });
let open: any[] = [];
let taken: any[] = [];
let ticked: any[] = [];
let vehicleOf: (driverId: string) => any = () => ({ vehicleId: VEHICLE });
let vehicleExtra: (id: string) => any = () => ({});
let driverIds: string[] = [];
beforeEach(() => {
  open = [trip(BOOKING, "10:00")];
  taken = [];
  ticked = [];
  vehicleOf = () => ({ vehicleId: VEHICLE });
  vehicleExtra = () => ({});
  driverIds = [DRIVER];
});

const findOneAndUpdate = jest.fn((_f: any, update: any) => makeQuery({ _id: BOOKING, ...update }));
jest.mock("../src/app/modules/booking/booking.model", () => ({
  Booking: {
    // The second find reads the trips the drivers already have.
    // Only "why not taken" looks trips up by id alone.
    find: (f: any) => makeQuery(f?.driverId?.$in?.[0] ? taken : f?.isApproved ? open : ticked.filter((t) => f._id.$in.map(String).includes(t._id))),
    findOneAndUpdate: (f: any, u: any) => findOneAndUpdate(f, u),
    updateMany: jest.fn(async () => ({})),
  },
}));
jest.mock("../src/app/modules/user", () => ({
  User: {
    find: () => makeQuery(driverIds.map((_id) => ({ _id, firstName: "Hasib", lastName: "Rahmani" }))),
    findById: () => makeQuery({ firstName: "Ann" }),
  },
}));
let onDuty = true;
jest.mock("../src/app/modules/driverduty", () => ({ isDriverOnDuty: async () => onDuty }));
jest.mock("../src/app/modules/vehicleassign", () => ({
  VehicleAssign: { findOne: (f: any) => makeQuery(vehicleOf(String(f.driverId))) },
}));
jest.mock("../src/app/modules/vehicle", () => ({
  Vehicle: {
    findById: (id: any) => makeQuery({ _id: String(id), manufacturer: "Toyota", model: "Sienna", licensePlateNumber: "ABC123", ...vehicleExtra(String(id)) }),
  },
}));
jest.mock("../src/helpers/dataScope", () => ({
  addScopeToFilter: jest.fn(),
  getDataScope: jest.fn(async () => null),
}));
jest.mock("../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: jest.fn() },
  collectSystemLogChanges: () => [],
}));
jest.mock("../src/app/modules/booking/booking.events", () => ({ emitBookingStatus: jest.fn() }));
jest.mock("../src/app/modules/booking/booking.notify", () => ({
  noticeDriverAssigned: jest.fn(),
  coveredByNotify: jest.fn(() => ["rider", "driver"]),
}));

import { bulkAssignDrivers, previewBulkAssign } from "../src/app/modules/booking/booking.bulkAssign";

it("bulk assign: $inc assignSeq and the driver's vehicle on each trip", async () => {
  const result = await bulkAssignDrivers({ id: "64b7f0c2a1b2c3d4e5f6a001", role: "SUPER_ADMIN" } as any, {});
  expect(result.assigned).toBe(1);
  const update = findOneAndUpdate.mock.calls[0][1];
  expect(update).toMatchObject({
    bookingStatus: "assigned",
    $inc: { assignSeq: 1 },
    vehicle: { make: "Toyota", model: "Sienna", color: null, plate: "ABC123" },
  });
  expect(String(update.vehicleId)).toBe(VEHICLE);
});

// QA 23 Dec 2026 (D36-44): no vehicle = no trip, and no accidental overlaps.
const DRIVER2 = "64b7f0c2a1b2c3d4e5f60004";
const B2 = "64b7f0c2a1b2c3d4e5f6b002";
const B3 = "64b7f0c2a1b2c3d4e5f6b003";
const user = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "SUPER_ADMIN" } as any;

it("never picks a driver without a vehicle", async () => {
  driverIds = [DRIVER, DRIVER2];
  vehicleOf = (id) => (id === DRIVER2 ? { vehicleId: VEHICLE } : null);
  open = [trip(BOOKING, "8:00 AM"), trip(B2, "11:00 AM")];
  const r = await bulkAssignDrivers(user, {});
  expect(r.assignments.map((a) => a.driverId)).toEqual([DRIVER2, DRIVER2]);
  vehicleOf = () => null;
  await expect(bulkAssignDrivers(user, {})).rejects.toThrow(/active vehicle/);
});

it("two 9 AM trips go to two drivers; the third is skipped", async () => {
  driverIds = [DRIVER, DRIVER2];
  open = [trip(BOOKING, "9:00 AM"), trip(B2, "9:00 AM"), trip(B3, "9:30 AM")];
  const r = await bulkAssignDrivers(user, {});
  expect(new Set(r.assignments.map((a) => a.driverId)).size).toBe(2);
  expect(r.skipped).toEqual([B3]);
});

it("respects the trips a driver already has", async () => {
  taken = [{ driverId: DRIVER, ...trip(B2, "9:30 AM") }];
  open = [trip(BOOKING, "9:00 AM"), trip(B3, "1:00 PM")];
  const r = await bulkAssignDrivers(user, {});
  expect(r.assignments.map((a) => a.bookingId)).toEqual([B3]);
  expect(r.skipped).toEqual([BOOKING]);
});

it("a wheelchair rider only goes to a wheelchair vehicle, and is placed first", async () => {
  const VAN = "64b7f0c2a1b2c3d4e5f6e002";
  driverIds = [DRIVER, DRIVER2];
  vehicleOf = (id) => ({ vehicleId: id === DRIVER2 ? VAN : VEHICLE });
  vehicleExtra = (id) => ({ configurationType: id === VAN ? "wheelchair_van" : "Sedan" });
  const wheelchair = { mobilityRequirements: { name: "Power Wheelchair" } };
  open = [trip(BOOKING, "9:00 AM"), { ...trip(B2, "9:00 AM"), ...wheelchair }, { ...trip(B3, "9:15 AM"), ...wheelchair }];
  const r = await bulkAssignDrivers(user, {});
  expect(r.assignments.map((a) => [a.bookingId, a.driverId])).toEqual([[B2, DRIVER2], [BOOKING, DRIVER]]);
  expect(r.skipped).toEqual([B3]);
});

describe("preview, reason and distance", () => {
  const at = (mi: number) => [-77.5 + mi / 54.9, 37.4];
  beforeEach(() => {
    driverIds = [DRIVER, DRIVER2];
    vehicleOf = (id) => ({ vehicleId: id === DRIVER2 ? "64b7f0c2a1b2c3d4e5f6e002" : VEHICLE });
    vehicleExtra = (id) => ({ depotLocation: at(id === VEHICLE ? 40 : 1) });
    open = [{ ...trip(BOOKING, "9:00 AM"), pickupLocation: at(0), dropOffLocation: at(5) }];
  });
  it("picks the closer driver, says why, and saves nothing", async () => {
    findOneAndUpdate.mockClear();
    const p = await previewBulkAssign(user, {});
    expect(p.assignments).toMatchObject([{ bookingId: BOOKING, driverId: DRIVER2, pickupTime: "9:00 AM", reason: expect.stringMatching(/mi to the pickup from the depot/) }]);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(await previewBulkAssign(user, {})).toEqual(p);
  });
  it("assigns only what was shown: a changed driver or an unseen trip is skipped", async () => {
    const same = await bulkAssignDrivers(user, { shown: [{ bookingId: BOOKING, driverId: DRIVER2 }] });
    expect(same.assigned).toBe(1);
    const changed = await bulkAssignDrivers(user, { shown: [{ bookingId: BOOKING, driverId: DRIVER }] });
    expect(changed).toMatchObject({ assigned: 0, skipped: [BOOKING] });
    expect((await bulkAssignDrivers(user, { shown: [] })).assigned).toBe(0);
  });
  it("says why a trip has no driver", async () => {
    taken = [DRIVER, DRIVER2].map((driverId) => ({ driverId, ...trip(B2, "9:30 AM") }));
    expect((await previewBulkAssign(user, {})).skipped).toMatchObject([{ bookingId: BOOKING, reason: "No fitting driver is free at this time." }]);
  });
});

describe("nothing to assign is an answer, not a server error (QA 24 Dec 2026)", () => {
  const base = { isApproved: "approved", bookingStatus: "confirmed", driverId: null };
  afterEach(() => (onDuty = true));
  it("no trips: an empty preview, even with nobody on duty", async () => {
    open = [];
    onDuty = false;
    expect(await previewBulkAssign(user, {})).toEqual({ totalBookings: 0, totalDrivers: 0, assignments: [], skipped: [] });
  });
  it("ticked trips it does not take are each named with the reason", async () => {
    open = [];
    ticked = [
      { ...trip(BOOKING, "9:00 AM"), ...base },
      { ...trip(B2, "9:00 AM"), ...base, driverId: DRIVER },
      { ...trip(B3, "9:00 AM"), ...base, isApproved: "pending", bookingStatus: "pending" },
    ];
    const p = await previewBulkAssign(user, { bookingIds: [BOOKING, B2, B3] });
    expect(p.skipped.map((s) => s.reason)).toEqual([
      "Auto-Assign covers today and tomorrow only. Assign this trip by hand.",
      "This trip already has a driver.",
      "This trip is not approved yet.",
    ]);
    await expect(bulkAssignDrivers(user, { bookingIds: [BOOKING] })).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/today and tomorrow/) });
  });
  it("a mix: one is suggested, the other explained", async () => {
    ticked = [{ ...trip(B2, "9:00 AM"), ...base }];
    const p = await previewBulkAssign(user, { bookingIds: [BOOKING, B2] });
    expect(p.assignments.map((a) => a.bookingId)).toEqual([BOOKING]);
    expect(p.skipped.map((s) => s.bookingId)).toEqual([B2]);
  });
  it("nobody on duty: a clear 409", async () => {
    onDuty = false;
    await expect(previewBulkAssign(user, {})).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/^No active \(on-duty\) drivers available/) });
  });
});
