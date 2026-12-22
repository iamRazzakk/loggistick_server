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

const findOneAndUpdate = jest.fn((_f: any, update: any) => makeQuery({ _id: BOOKING, ...update }));
jest.mock("../src/app/modules/booking/booking.model", () => ({
  Booking: {
    find: () => makeQuery([{ _id: BOOKING, serviceDate: "2099-01-01", pickupTime: "10:00" }]),
    findOneAndUpdate: (f: any, u: any) => findOneAndUpdate(f, u),
    updateMany: jest.fn(async () => ({})),
  },
}));
jest.mock("../src/app/modules/user", () => ({
  User: {
    find: () => makeQuery([{ _id: DRIVER, firstName: "Hasib", lastName: "Rahmani" }]),
    findById: () => makeQuery({ firstName: "Ann" }),
  },
}));
jest.mock("../src/app/modules/driverduty", () => ({ isDriverOnDuty: async () => true }));
jest.mock("../src/app/modules/vehicleassign", () => ({
  VehicleAssign: { findOne: () => makeQuery({ vehicleId: VEHICLE }) },
}));
jest.mock("../src/app/modules/vehicle", () => ({
  Vehicle: {
    findById: () => makeQuery({ _id: VEHICLE, manufacturer: "Toyota", model: "Sienna", licensePlateNumber: "ABC123" }),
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

import { bulkAssignDrivers } from "../src/app/modules/booking/booking.bulkAssign";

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
