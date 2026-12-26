// QA 25 Dec 2026: one clock for trip times and payments, trip number search,
// duty sessions that span days, incident deadlines, processor info.
jest.mock("../src/helpers/dataScope", () => ({ DATA_SCOPE_QUERY_KEYS: [] }));
import { formatInstant, formatTripStamp, tripStampInstant, tripStampNow } from "../src/util/tripStamp";
import { tripNumberFilter } from "../src/util/tripNumberSearch";
import { paymentTable } from "../src/app/modules/payment/payment.export";
import { tripHistoryTable } from "../src/app/modules/booking/booking.export";
import { withOverlappingSessions } from "../src/app/modules/driverduty/driverduty.service";
import { respondByFor } from "../src/app/modules/reports/reports.service";
import { DISPATCHER_FRONTEND_ROUTES } from "../src/util/permissionRouteList";

const ET = "America/New_York";

describe("trip times are UTC in the database, business time on screen", () => {
  it("D06685: saved 21:08 is 4:08 PM Eastern", () => {
    expect(formatTripStamp("2026-12-14 21:08:00", ET, true)).toBe("12/14/2026, 4:08 PM EST");
  });
  it("summer time and a midnight crossing", () => {
    expect(formatTripStamp("2026-07-02 03:30:00", ET, true)).toBe("07/01/2026, 11:30 PM EDT");
  });
  it("what is written reads back as the same second", () => {
    const now = new Date("2026-12-14T20:45:40.035Z");
    expect(tripStampNow(now)).toBe("2026-12-14 20:45:40");
    expect(tripStampInstant(tripStampNow(now))?.toISOString()).toBe("2026-12-14T20:45:40.000Z");
  });
  it.each(["", undefined, null, "soon"])("%p is no time", (v) => {
    expect(tripStampInstant(v)).toBeNull();
    expect(formatTripStamp(v)).toBe("");
  });
  it("both exports print the zone, and agree", () => {
    const trip = tripHistoryTable(
      [{ _id: "64b7f0c2a1b2c3d4e5d06685", driverDropOffAt: "2026-12-14 21:07:37" }],
      "SUPER_ADMIN",
      "driverDropOffAt",
    ).rows[0].driverDropOffAt;
    const paid = paymentTable([
      { bookingId: "64b7f0c2a1b2c3d4e5d06685", createdAt: "2026-12-14T21:07:37.000Z" },
    ]).rows[0];
    expect(trip).toBe("12/14/2026, 4:07 PM EST");
    expect(paid.createdAt).toBe(trip);
    expect(paid.tripNumber).toBe("LOGISS-D06685");
  });
  it("an unreadable instant is empty", () => expect(formatInstant("nope")).toBe(""));
});

describe("trip number search", () => {
  it.each(["D06685", "d06685", "#D06685", "LOGISS-D06685", " logiss-d06685 "])("%p", (v) => {
    expect(tripNumberFilter(v, "bookingId")).toEqual({
      $expr: { $regexMatch: { input: { $toString: "$bookingId" }, regex: "d06685$" } },
    });
  });
  it.each(["Ann", "TXN-BE4B12", "", undefined, ".*"])("%p is not a trip number", (v) => {
    expect(tripNumberFilter(v)).toBeNull();
  });
});

describe("duty sessions that began before the range", () => {
  it("adds earlier logs that are open or end inside it", () => {
    const f: any = withOverlappingSessions({ driverId: "d", date: { $gte: "2026-12-24", $lte: "2026-12-26" } });
    expect(f.driverId).toBe("d");
    expect(f.$or[0]).toEqual({ date: { $gte: "2026-12-24", $lte: "2026-12-26" } });
    expect(f.$or[1].date).toEqual({ $lt: "2026-12-24" });
    expect(f.$or[1].sessions.$elemMatch.$or[0]).toEqual({ endTime: null });
  });
  it("leaves one exact day and no range alone", () => {
    expect(withOverlappingSessions({ date: "2026-12-24" })).toEqual({ date: "2026-12-24" });
    expect(withOverlappingSessions({ driverId: "d" })).toEqual({ driverId: "d" });
  });
});

describe("incident response deadline", () => {
  const now = Date.parse("2026-12-26T00:00:00Z");
  const hours = (d?: Date) => d && (d.getTime() - now) / 3_600_000;
  it("safety 24 h, complaint 72 h, or the funding source's own", () => {
    expect(hours(respondByFor("safety", "", null, now))).toBe(24);
    expect(hours(respondByFor("complaint", "", null, now))).toBe(72);
    expect(hours(respondByFor(undefined, "There was an accident", null, now))).toBe(24);
    expect(hours(respondByFor(undefined, "Late", { complaintResponseDeadlineHours: 48 }, now))).toBe(48);
    expect(respondByFor("complaint", "", { complaintResponseDeadlineHours: 0 }, now)).toBeUndefined();
  });
});

it("Notification Management is a page that can be granted", () => {
  expect(DISPATCHER_FRONTEND_ROUTES).toContain("/settings/notifications");
});
