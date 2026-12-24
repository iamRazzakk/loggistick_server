// QA 12/22 round 5 (Scheduled / Operations).
// #3: #LOGISS-9A921C is Wheelchair in Bookings but Ambulatory on Scheduled.
//     GET /bookings/schedule did not populate mobilityRequirements, so the
//     dashboard got a bare id and fell back to "Ambulatory".
// #9: "today" for the Scheduled / Operations counts is the business day
//     (America/New_York by default), not the server's local date; started and
//     finished trips count under both status spellings the model allows.
const populateCalls: any[] = [];
let findFilter: any = null;

const makeQuery = (rows: any[]) => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit"]) q[name] = () => q;
  q.populate = (arg: any) => (populateCalls.push(arg), q);
  q.lean = () => q;
  q.exec = async () => rows;
  q.getFilter = () => findFilter;
  q.model = { countDocuments: async () => rows.length };
  return q;
};

let aggregateRows: { _id: string; count: number }[] = [];
const aggregate = jest.fn(async (_pipeline: any[]) => aggregateRows);

jest.mock("../src/app/modules/booking", () => ({
  Booking: {
    find: (filter: any) => ((findFilter = filter), makeQuery([])),
    aggregate: (pipeline: any[]) => aggregate(pipeline),
  },
  countyIdsFromQuery: () => [],
  showReturnLegTime: async () => {},
}));
jest.mock("../src/app/modules/serviceAndTariff", () => ({
  County: { find: () => makeQuery([]) },
}));
jest.mock("../src/helpers/dataScope", () => ({
  getDataScope: async () => null,
  addScopeToFilter: (filter: any) => filter,
}));

import { ScheduledServices } from "../src/app/modules/scheduled/scheduled.service";

beforeEach(() => {
  populateCalls.length = 0;
  findFilter = null;
  aggregateRows = [];
});

describe("QA round 5 #3: Scheduled list mobility", () => {
  it("populates mobilityRequirements with its name", async () => {
    await ScheduledServices.getAllBookingScheduledTodayFromDB({ serviceDate: "2026-12-22" });
    const paths = populateCalls.flat().map((p: any) => p.path);
    expect(paths).toContain("mobilityRequirements");
    const mobility = populateCalls.flat().find((p: any) => p.path === "mobilityRequirements");
    expect(String(mobility.select)).toContain("name");
  });
});

describe("QA round 5 #9: one definition of trips today", () => {
  // 22 Dec 2026, 10:30 PM in New York = 23 Dec 03:30 UTC (and 09:30 in Dhaka).
  const LATE_EVENING_NY = Date.UTC(2026, 11, 23, 3, 30);

  it("counts the business day's bookings, not the server's date", async () => {
    await ScheduledServices.getTodayScheduledTripsOnboardingFromDB(undefined, LATE_EVENING_NY);
    const match = aggregate.mock.calls[0][0][0].$match;
    expect(match.serviceDate).toBe("2026-12-22");
  });

  it("counts every status in the total and both spellings of started / completed", async () => {
    aggregateRows = [
      { _id: "assigned", count: 2 },
      { _id: "in-progress", count: 1 },
      { _id: "trip-started", count: 1 },
      { _id: "completed", count: 1 },
      { _id: "trip-completed", count: 2 },
      { _id: "cancelled", count: 1 },
      { _id: "pending", count: 1 },
    ];
    const res = await ScheduledServices.getTodayScheduledTripsOnboardingFromDB(
      undefined,
      LATE_EVENING_NY,
    );
    expect(res).toEqual({
      todayTotalTrips: 9,
      todayAssignedStatusTrips: 2,
      todayInProgressStatusTrips: 2,
      todayCompletedStatusTrips: 3,
      todayCancelledStatusTrips: 1,
    });
  });

  it("defaults the schedule list to the business day too", async () => {
    jest.useFakeTimers().setSystemTime(LATE_EVENING_NY);
    try {
      await ScheduledServices.getAllBookingScheduledTodayFromDB({});
    } finally {
      jest.useRealTimers();
    }
    expect(findFilter.serviceDate).toBe("2026-12-22");
  });
});
