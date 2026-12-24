// QA 24 Dec 2026 #3: #LOGISS-855D2B (round trip) showed no return time on
// Scheduled although its return trip had a pickup time (Will Call activated
// after booking: only the return leg gets the time).
let rows: any[] = [];
let legs: any[] = [];
const finds: any[] = [];

jest.mock("../src/app/modules/booking/booking.model", () => ({
  Booking: {
    find: (filter: any) => {
      finds.push(filter);
      const isLegs = Boolean(filter._id);
      const q: any = {};
      for (const n of ["find", "select", "sort", "skip", "limit", "populate"]) q[n] = () => q;
      q.lean = async () => legs;
      q.exec = async () => (isLegs ? legs : rows);
      q.getFilter = () => filter;
      q.model = { countDocuments: async () => rows.length };
      return q;
    },
  },
}));
jest.mock("../src/app/modules/booking", () => ({
  Booking: jest.requireMock("../src/app/modules/booking/booking.model").Booking,
  countyIdsFromQuery: () => [],
  showReturnLegTime: (rows: any[]) =>
    jest.requireActual("../src/app/modules/booking/booking.returnTime").showReturnLegTime(rows),
}));
jest.mock("../src/app/modules/serviceAndTariff", () => ({ County: {} }));
jest.mock("../src/helpers/dataScope", () => ({
  getDataScope: async () => null,
  addScopeToFilter: (filter: any) => filter,
}));

import { ScheduledServices } from "../src/app/modules/scheduled/scheduled.service";

const load = async () =>
  (await ScheduledServices.getAllBookingScheduledTodayFromDB({ serviceDate: "2026-12-28" }))
    .data as any[];

beforeEach(() => {
  finds.length = 0;
  legs = [];
});

describe("Scheduled: return time of a round trip", () => {
  it("comes from the return leg when the outbound has none", async () => {
    rows = [{ _id: "out", legRole: "outbound", linkedLegId: "ret" }];
    legs = [{ _id: "ret", pickupTime: "11:30 AM" }];
    expect((await load())[0].returnTime).toBe("11:30 AM");
  });

  it("follows a return leg that was moved after booking", async () => {
    rows = [{ _id: "out", legRole: "outbound", linkedLegId: "ret", returnTime: "02:00 PM" }];
    legs = [{ _id: "ret", pickupTime: "03:15 PM" }];
    expect((await load())[0].returnTime).toBe("03:15 PM");
  });

  it("shows none while the return is an open Will Call", async () => {
    rows = [{ _id: "out", legRole: "outbound", linkedLegId: "ret" }];
    legs = [{ _id: "ret", pickupTime: "WILL CALL" }];
    expect((await load())[0].returnTime).toBeUndefined();
  });

  it("keeps the saved time when the return leg is gone", async () => {
    rows = [{ _id: "out", legRole: "outbound", linkedLegId: "ret", returnTime: "02:00 PM" }];
    expect((await load())[0].returnTime).toBe("02:00 PM");
  });

  it("no extra query without round trips", async () => {
    rows = [{ _id: "a" }, { _id: "b", legRole: "return", linkedLegId: "out" }];
    await load();
    expect(finds).toHaveLength(1);
  });
});
