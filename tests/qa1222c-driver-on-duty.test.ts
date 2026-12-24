// QA 12/22 round 3, R3-2: Drivers page said 2 available (Hasib Rahmani, Rakib
// Bhai), Operations said 1 on duty (Hasib). Operations counts DriverDuty rows
// with an open session; the Drivers page showed User.isOnDuty, a copy that can
// be left behind. Both now use driverduty.onDuty (pending toggles written,
// then DriverDuty rows with isOnDuty: true).
const order: string[] = [];

const makeQuery = (rows: any[], filter: any = {}) => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate"]) q[name] = () => q;
  q.lean = () => q;
  q.exec = async () => rows;
  q.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  q.getFilter = () => filter;
  q.model = { countDocuments: async () => rows.length };
  return q;
};

const HASIB = "64b7f0c2a1b2c3d4e5f60001";
const RAKIB = "64b7f0c2a1b2c3d4e5f60002";

/** DriverDuty rows with an open session (what Operations lists). */
let dutyRows: any[] = [];
const dutyFind = jest.fn((filter: any) => {
  order.push("duty.find");
  const ids: string[] | null = filter.driverId ? filter.driverId.$in.map(String) : null;
  return makeQuery(
    dutyRows.filter((row) => !ids || ids.includes(String(row.driverId))),
    filter,
  );
});
jest.mock("../src/app/modules/driverduty/driverduty.model", () => ({
  DriverDuty: { find: (f: any) => dutyFind(f), exists: jest.fn(async () => null) },
}));
const flush = jest.fn(async (id: string) => (order.push(`flush:${id}`), { flushed: 1 }));
jest.mock("../src/app/modules/driverduty/driverduty.processor", () => ({
  applyDutyToggleInCache: jest.fn(),
  endDutyIfOnDuty: jest.fn(),
  flushDutyToDB: (id: string) => flush(id),
}));
let dirty: string[] | Error = [];
jest.mock("../src/app/modules/driverduty/driverduty.cache", () => ({
  listDirtyDrivers: jest.fn(async () => {
    if (dirty instanceof Error) throw dirty;
    return dirty;
  }),
  peekDutyState: jest.fn(async () => null),
  presentDutyDay: jest.fn(),
  stateIsOnDuty: jest.fn(() => false),
  isDriverOnDuty: jest.fn(async () => false),
}));

let userRows: any[] = [];
jest.mock("../src/app/modules/user", () => ({
  User: { find: () => makeQuery(userRows) },
}));
// The list also counts each driver's trips.
jest.mock("../src/app/modules/booking", () => ({ Booking: { aggregate: async () => [] } }));
jest.mock("../src/app/modules/vehicleassign", () => ({
  VehicleAssign: { find: () => makeQuery([]) },
}));
jest.mock("../src/app/modules/driverDocuments", () => ({ activationBlockers: async () => [] }));
jest.mock("../src/helpers/notificationsHelper", () => ({
  notifyStaff: jest.fn(),
  sendNotifications: jest.fn(),
  sendPushNotification: jest.fn(),
}));
jest.mock("../src/helpers/emailHelper", () => ({ emailHelper: { sendEmail: jest.fn() } }));

import { ApplicationsServices } from "../src/app/modules/applications/applications.service";
import { onDutyDriverIds } from "../src/app/modules/driverduty";
import { DriverDutyServices } from "../src/app/modules/driverduty/driverduty.service";

beforeEach(() => {
  order.length = 0;
  dirty = [];
  dutyRows = [{ driverId: HASIB, isOnDuty: true }];
  // Rakib's copy on the user says on duty, but he has no open duty session.
  userRows = [
    { _id: HASIB, firstName: "Hasib", isOnDuty: true },
    { _id: RAKIB, firstName: "Rakib", isOnDuty: true },
  ];
});

describe("onDutyDriverIds (the shared definition)", () => {
  it("writes pending toggles, then reads on-duty DriverDuty rows of these drivers", async () => {
    dirty = [RAKIB];
    const ids = await onDutyDriverIds([HASIB, RAKIB, "nope", null]);
    expect(order).toEqual([`flush:${RAKIB}`, "duty.find"]);
    const filter = dutyFind.mock.calls[0][0];
    expect(filter.isOnDuty).toBe(true);
    expect(filter.driverId.$in.map(String)).toEqual([HASIB, RAKIB]);
    expect([...ids]).toEqual([HASIB]);
  });

  it("no valid ids: nothing is read", async () => {
    expect((await onDutyDriverIds(["nope", undefined])).size).toBe(0);
    expect(dutyFind).not.toHaveBeenCalled();
  });

  it("a cache outage still answers from the saved rows", async () => {
    dirty = new Error("redis down");
    expect([...(await onDutyDriverIds([HASIB, RAKIB]))]).toEqual([HASIB]);
  });
});

describe("Drivers page and Operations show the same drivers on duty", () => {
  it("GET /applications/drivers: isOnDuty comes from duty sessions, not the copy on the user", async () => {
    const { data } = (await ApplicationsServices.getAllDriverFromDB({})) as { data: any[] };
    expect(data.map((d) => [d.firstName, d.isOnDuty])).toEqual([
      ["Hasib", true],
      ["Rakib", false],
    ]);
  });

  it("same count as GET /driver-duty/active", async () => {
    const drivers = (await ApplicationsServices.getAllDriverFromDB({})) as { data: any[] };
    const active = await DriverDutyServices.getAllActiveDriversFromDB({});
    expect(drivers.data.filter((d) => d.isOnDuty)).toHaveLength(active.meta.total);
    expect(active.meta.total).toBe(1);
    // Both read the same rows.
    for (const call of dutyFind.mock.calls) expect(call[0].isOnDuty).toBe(true);
  });

  it("a toggle still in the cache is written first, so the driver shows on duty at once", async () => {
    dirty = [RAKIB];
    flush.mockImplementationOnce(async (id: string) => {
      dutyRows.push({ driverId: id, isOnDuty: true });
      return { flushed: 1 };
    });
    const { data } = (await ApplicationsServices.getAllDriverFromDB({})) as { data: any[] };
    expect(data.map((d) => d.isOnDuty)).toEqual([true, true]);
  });

  it("duty can't be read: the saved value is shown, the list still loads", async () => {
    dutyFind.mockImplementationOnce(() => {
      throw new Error("db down");
    });
    const { data } = (await ApplicationsServices.getAllDriverFromDB({})) as { data: any[] };
    expect(data.map((d) => d.isOnDuty)).toEqual([true, true]);
  });
});
