// QA 12/22 D: Drivers page (User.isOnDuty, written at once on a toggle) said 2
// available, Operations (GET /driver-duty/active, DriverDuty rows, written by
// a delayed flush job) said 1. The active list now writes pending toggles first.
const order: string[] = [];

const makeQuery = (result: any) => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate", "lean"]) q[name] = () => q;
  q.exec = async () => (order.push("query"), result);
  q.getFilter = () => ({ isOnDuty: true });
  q.model = { countDocuments: async () => (Array.isArray(result) ? result.length : 0) };
  return q;
};

let mockRows: any[] = [];
const mockFind = jest.fn((_filter: any) => makeQuery(mockRows));
jest.mock("../src/app/modules/driverduty/driverduty.model", () => ({
  DriverDuty: { find: (f: any) => mockFind(f), exists: jest.fn(async () => null) },
}));
const mockFlush = jest.fn(async (id: string) => (order.push(`flush:${id}`), { flushed: 1 }));
jest.mock("../src/app/modules/driverduty/driverduty.processor", () => ({
  applyDutyToggleInCache: jest.fn(),
  flushDutyToDB: (id: string) => mockFlush(id),
}));
let mockDirty: string[] | Error = [];
jest.mock("../src/app/modules/driverduty/driverduty.cache", () => ({
  listDirtyDrivers: jest.fn(async () => {
    if (mockDirty instanceof Error) throw mockDirty;
    return mockDirty;
  }),
  peekDutyState: jest.fn(async () => null),
  presentDutyDay: jest.fn(),
  stateIsOnDuty: jest.fn(() => false),
  isDriverOnDuty: jest.fn(async () => false),
}));
jest.mock("../src/app/modules/user", () => ({ User: {} }));
jest.mock("../src/helpers/notificationsHelper", () => ({ notifyStaff: jest.fn() }));

import { DriverDutyServices } from "../src/app/modules/driverduty/driverduty.service";

beforeEach(() => {
  order.length = 0;
  mockRows = [];
  mockDirty = [];
});

describe("GET /driver-duty/active (Operations 'On Duty Now')", () => {
  it("writes drivers' pending duty toggles before counting on-duty rows", async () => {
    mockDirty = ["driver-hasib", "driver-rakib"];
    mockRows = [{ driverId: "driver-hasib" }, { driverId: "driver-rakib" }];
    const result = await DriverDutyServices.getAllActiveDriversFromDB({ page: 1, limit: 10 });
    expect(order).toEqual(["flush:driver-hasib", "flush:driver-rakib", "query"]);
    expect(mockFind).toHaveBeenCalledWith({ isOnDuty: true });
    expect(result.data).toHaveLength(2);
    expect(result.meta.total).toBe(2);
  });

  it("a cache outage still returns the saved rows", async () => {
    mockDirty = new Error("redis down");
    mockRows = [{ driverId: "driver-hasib" }];
    const result = await DriverDutyServices.getAllActiveDriversFromDB({});
    expect(mockFlush).not.toHaveBeenCalled();
    expect(result.data).toHaveLength(1);
  });
});
