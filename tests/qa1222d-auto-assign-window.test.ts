import { autoAssignServiceDateRange } from "../src/app/modules/booking/booking.autoAssignWindow";

describe("Auto-Assign date window (QA 12/22 round 5)", () => {
  it("covers today and tomorrow in the business time zone", () => {
    // 2026-12-22 15:00 UTC = 10:00 in New York
    const r = autoAssignServiceDateRange(Date.UTC(2026, 11, 22, 15, 0));
    expect(r).toEqual({ $gte: "2026-12-22", $lte: "2026-12-23" });
  });
  it("uses the business day, not the UTC day, just after UTC midnight", () => {
    // 2026-12-23 02:00 UTC = 21:00 on the 22nd in New York
    const r = autoAssignServiceDateRange(Date.UTC(2026, 11, 23, 2, 0));
    expect(r).toEqual({ $gte: "2026-12-22", $lte: "2026-12-23" });
  });
  it("rolls over month and year ends", () => {
    const r = autoAssignServiceDateRange(Date.UTC(2026, 11, 31, 15, 0));
    expect(r).toEqual({ $gte: "2026-12-31", $lte: "2027-01-01" });
  });
  it("excludes past and later dates", () => {
    const r = autoAssignServiceDateRange(Date.UTC(2026, 11, 22, 15, 0));
    const inside = (d: string) => d >= r.$gte && d <= r.$lte;
    expect(inside("2026-12-21")).toBe(false);
    expect(inside("2026-12-24")).toBe(false);
    expect(inside("2026-12-22")).toBe(true);
  });
});
