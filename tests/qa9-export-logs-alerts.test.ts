// QA 23 Dec 2026 interim report: export columns, log search, outdated alerts.
jest.mock("../src/queue/booking.queue", () => ({}));
jest.mock("../src/firebase", () => ({}));
jest.mock("../src/config/redis.config", () => ({ RedisClient: {} }));
jest.mock("../src/redis/redis.service", () => ({ redisService: {} }));

import { tripHistoryTable } from "../src/app/modules/booking/booking.export";
import { entityIdFilter } from "../src/app/modules/systemLog/systemLog.service";
import { outdatedAlerts } from "../src/app/modules/booking/booking.notify";

const row = (over: any, role = "SUPER_ADMIN") =>
  tripHistoryTable([{ _id: "64b7f0c2a1b2c3d4e5855d9d", ...over }] as any, role).rows[0] as any;

describe("trip history export", () => {
  it("says cancelled / no-show from the status, not from the charge policy", () => {
    expect(row({ bookingStatus: "cancelled", cancellationOutcome: "passenger_only" })).toMatchObject({ isCancelled: "yes", isNoShow: "no" });
    expect(row({ bookingStatus: "no-show", noShowOutcome: "none" })).toMatchObject({ isCancelled: "no", isNoShow: "yes" });
  });
  it("keeps the original quote next to a $0 final charge", () => {
    expect(row({ bookingStatus: "cancelled", totalPrice: 0, originalQuote: { totalPrice: 47.38 } })).toMatchObject({ originalQuote: 47.38, totalPrice: 0 });
  });
  it("a return leg has no appointment; other trips keep theirs", () => {
    expect(row({ legRole: "return", appointmentTime: "2:00 PM" }).appointmentTime).toBe("");
    expect(row({ legRole: "outbound", appointmentTime: "10:00 AM" }).appointmentTime).toBe("10:00 AM");
  });
  it("drops the two misleading columns and hides the quote from riders", () => {
    const keys = tripHistoryTable([], "SUPER_ADMIN").columns.map((c) => c.key);
    expect(keys).not.toContain("adminStatus");
    expect(keys).not.toContain("price");
    expect(tripHistoryTable([], "USER").columns.map((c) => c.key)).not.toContain("originalQuote");
  });
});

describe("system log search", () => {
  it.each(["LOGISS-970FF7", "#LOGISS-970FF7", "970ff7", "#970FF7"])("%s finds the trip", (q) => {
    const f: any = entityIdFilter(q);
    expect(new RegExp(f.entityId.$regex, f.entityId.$options).test("64b7f0c2a1b2c3d4e5970ff7")).toBe(true);
  });
  it("full id is exact, empty is no filter, objects are ignored", () => {
    expect(entityIdFilter("64b7f0c2a1b2c3d4e5970ff7")).toEqual({ entityId: "64b7f0c2a1b2c3d4e5970ff7" });
    expect(entityIdFilter("")).toEqual({});
    expect(entityIdFilter({ $ne: "" })).toEqual({});
  });
});

describe("outdated alerts", () => {
  const base = { bookingStatus: "assigned", driverId: "d", serviceDate: "2026-12-24", pickupTime: "9:00 AM" };
  it("pickup clears missed / late alerts", () => {
    expect(outdatedAlerts({ ...base, bookingStatus: "confirmed" }, { ...base, bookingStatus: "trip-started" })).toContain("trip.pickup_missed");
  });
  it("a driver clears only the no-driver alert", () => {
    expect(outdatedAlerts({ ...base, driverId: null }, base)).toEqual(["trip.unassigned_near_pickup"]);
  });
  it("a real missed pickup stays open", () => {
    expect(outdatedAlerts(base, { ...base, tripNote: "x" })).toEqual([]);
  });
});

// QA 24 Dec 2026: one row said "8:33 PM" while the others said "09:00 AM".
it("export times are written one way", () => {
  const cell = (key: string, booking: any) => row(booking)[key];
  expect(cell("pickupTime", { pickupTime: "8:33 PM" })).toBe("08:33 PM");
  expect(cell("pickupTime", { pickupTime: "12:05 AM" })).toBe("12:05 AM");
  expect(cell("returnTime", { returnTime: "14:00" })).toBe("02:00 PM");
  expect(cell("pickupTime", { pickupTime: "WILL CALL" })).toBe("WILL CALL");
  expect(cell("returnTime", {})).toBe("");
});
