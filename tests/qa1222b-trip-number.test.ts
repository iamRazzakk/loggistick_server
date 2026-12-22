// QA 12/22 Bug 7: every generated text uses one trip-number format,
// "#LOGISS-9A921B", never a hand-built "#9A921B".
const ID_A = "64b7f0c2a1b2c3d4e59a921b";
const ID_B = "64b7f0c2a1b2c3d4e529b994";

let mockOpenTrips: any[] = [];
jest.mock("../src/app/modules/booking", () => ({
  Booking: {
    find: () => ({ select: () => ({ limit: () => ({ lean: async () => mockOpenTrips }) }) }),
    distinct: jest.fn(async () => []),
  },
}));
const mockNotify = jest.fn(async (event: string, _ctx?: any) => ({ event, queued: 1, skipped: 0 }));
jest.mock("../src/app/modules/notify/notify.service", () => ({ notify: (e: string, c: any) => mockNotify(e, c) }));
jest.mock("../src/app/modules/notification", () => ({ Notification: {} }));
jest.mock("../src/app/modules/notify/notify.model", () => ({
  ...jest.requireActual("../src/app/modules/notify/notify.model"),
  NotifySettings: { findOne: () => ({ lean: async () => null }) },
}));

const mockActivityCreate = jest.fn(async (doc: any) => doc);
const mockActivityFind = jest.fn((_filter: any) => ({
  sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => [] }) }) }),
}));
jest.mock("../src/app/modules/tripActivity/tripActivity.model", () => ({
  TripActivity: {
    create: (doc: any) => mockActivityCreate(doc),
    find: (filter: any) => mockActivityFind(filter),
    countDocuments: async () => 0,
  },
}));
jest.mock("../src/app/modules/user", () => ({
  User: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
}));
jest.mock("../src/helpers/dataScope", () => ({
  getDataScope: async () => null,
  fundingSourceFilter: () => ({}),
}));

import { formatTripNumber } from "../src/util/tripNumber";
import { unresolvedTrips } from "../src/app/modules/notify/notify.jobs";
import { tripNo } from "../src/app/modules/notify/notify.vars";
import { tripNumber } from "../src/app/modules/booking/booking.notificationCopy";
import { tripHistoryTable } from "../src/app/modules/booking/booking.export";
import { TripActivityServices } from "../src/app/modules/tripActivity/tripActivity.service";

beforeEach(() => {
  jest.clearAllMocks();
  mockOpenTrips = [];
});

describe("shared trip-number formatter", () => {
  it("formats ids, ObjectId-like values and populated docs the same way", () => {
    expect(formatTripNumber(ID_A)).toBe("LOGISS-9A921B");
    expect(formatTripNumber({ _id: ID_A })).toBe("LOGISS-9A921B");
    expect(formatTripNumber({ toString: () => ID_B })).toBe("LOGISS-29B994");
    expect(formatTripNumber(null)).toBe("");
    expect(formatTripNumber("")).toBe("");
  });

  it("notification vars, notification copy and exports all use it", () => {
    expect(tripNo(ID_A)).toBe("LOGISS-9A921B");
    expect(tripNumber(ID_A)).toBe("LOGISS-9A921B");
    const table = tripHistoryTable([{ _id: ID_B } as any], "SUPER_ADMIN", "bookingId");
    expect(table.rows[0]).toEqual({ bookingId: "LOGISS-29B994" });
  });
});

describe("Unresolved trips notice", () => {
  it("lists the trips as #LOGISS-XXXXXX", async () => {
    mockOpenTrips = [
      { _id: ID_A, pickupTime: "09:00 AM", bookingStatus: "assigned" },
      { _id: ID_B, pickupTime: "10:00 AM", bookingStatus: "confirmed" },
    ];
    await unresolvedTrips("2020-12-21");
    expect(mockNotify).toHaveBeenCalledTimes(1);
    const [event, ctx] = mockNotify.mock.calls[0];
    expect(event).toBe("ops.unresolved_trips");
    expect(ctx.vars.date).toBe("12/21/2020");
    expect(ctx.vars.details).toBe("#LOGISS-9A921B (assigned), #LOGISS-29B994 (confirmed)");
    expect(ctx.vars.details).not.toMatch(/(^|[\s,])#9A921B/);
  });
});

describe("Trip activity log", () => {
  it("saves the trip number in the shared format", async () => {
    await TripActivityServices.recordTripActivity({
      before: { bookingStatus: "assigned" },
      after: { _id: ID_A, bookingStatus: "in-progress" },
      isDriverArrival: false,
    });
    expect(mockActivityCreate).toHaveBeenCalledWith(expect.objectContaining({ tripNo: "LOGISS-9A921B" }));
  });

  it("search by #LOGISS-XXXXXX also finds older rows saved as XXXXXX", async () => {
    await TripActivityServices.getTripActivitiesFromDB({ searchTerm: "#LOGISS-9A921B" });
    const filter = mockActivityFind.mock.calls[0][0];
    const tripClause = filter.$or.find((c: any) => c.tripNo).tripNo;
    expect(new RegExp(tripClause.$regex, tripClause.$options).test("9A921B")).toBe(true);
    expect(new RegExp(tripClause.$regex, tripClause.$options).test("LOGISS-9A921B")).toBe(true);
    // Names still match the full term.
    const nameClause = filter.$or.find((c: any) => c.riderName).riderName;
    expect(nameClause.$regex).toContain("LOGISS");
  });
});
