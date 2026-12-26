// QA 23 Dec 2026: the Funding Source's own report, recorded vehicle equipment
// and days left out of a recurring booking.
import { countyReportColumns, countyReportTable, spaceCode } from "../src/app/modules/booking/booking.countyReport";
import { vehicleFits } from "../src/app/modules/booking/booking.vehicleFit";
import { scopesOf } from "../src/app/modules/booking/booking.series.service";
import { generateRecurringDates } from "../src/util/recurringBooking";

jest.mock("../src/app/modules/booking/booking.create.service", () => ({}));
jest.mock("../src/app/modules/booking/booking.update.service", () => ({}));
jest.mock("../src/app/middlewares/checkDispatcherRoute", () => ({}));
jest.mock("../src/app/modules/booking/booking.audit", () => ({}));
jest.mock("../src/app/modules/booking/booking.model", () => ({ Booking: {} }));
jest.mock("../src/helpers/dataScope", () => ({}));
jest.mock("../src/app/modules/appApi", () => ({}));

const trip: any = {
  _id: "64b7f0c2a1b2c3d4e5855d9d",
  userId: { _id: "64b7f0c2a1b2c3d4e5f60001", firstName: "Ann", lastName: "Lee" },
  mobilityRequirements: { name: "Power Wheelchair" },
  pickupAddress: "1 Main St",
  dropOffAddress: "2 Oak Ave",
  serviceDate: "2026-12-28",
  pickupTime: "9:00 AM",
  driverArrivedAt: "2026-12-28 14:05:00",
  bookingStatus: "completed",
  billingMileage: 14.25,
  organizationContribution: 37.38,
  passengerCoPay: 10,
  passengerSeats: 1,
  internalPrivateNote: "do not share",
  pricingLegs: [{ zone: "inside" }],
  createdAt: "2026-12-23T17:45:08.000Z",
};
const ctx = {
  authorizationIds: new Map([["64b7f0c2a1b2c3d4e5f60001", "CH-1001"]]),
  timeZone: "America/New_York",
};

describe("county report", () => {
  it("uses the configured columns, in their order", () => {
    const columns = [
      "Passenger Name", "Authorization ID", "Trip ID", "Pickup", "Drop-off",
      "Mileage", "Inside/Outside", "Funding Source Charge",
    ];
    const out = countyReportTable([trip], { templateName: "Chesterfield Monthly Report", columns }, ctx);
    expect(out.columns.map((c) => c.header)).toEqual(columns);
    expect(Object.values(out.rows[0])).toEqual([
      "Ann Lee", "CH-1001", "LOGISS-855D9D", "1 Main St", "2 Oak Ave", 14.25, "Inside", 37.38,
    ]);
    expect(out.filename).toBe("chesterfield-monthly-report");
  });

  it("without configured columns: every field the county requires has a value source", () => {
    const columns = countyReportColumns([]);
    expect(columns).toHaveLength(18);
    expect(columns.filter((c) => !c.known)).toEqual([]);
    const row = Object.values(countyReportTable([trip], {}, ctx).rows[0]);
    expect(row).toContain("WCH");
    expect(row).toContain("12/23/2026, 12:45 PM");
  });

  it("an unknown column stays, empty, and is reported; private notes never go out", () => {
    const columns = ["Internal Note", "Trip ID"];
    expect(countyReportColumns(columns).map((c) => c.known)).toEqual([false, true]);
    expect(JSON.stringify(countyReportTable([trip], { columns }, ctx))).not.toContain("do not share");
  });

  it("a member / passenger ID column is never filled with the authorization number (QA 25 Dec 2026)", () => {
    const columns = ["Passenger Member ID", "Passenger ID", "Member ID", "Authorization ID"];
    expect(countyReportColumns(columns).map((c) => c.known)).toEqual([false, false, false, true]);
    expect(Object.values(countyReportTable([trip], { columns }, ctx).rows[0])).toEqual(["", "", "", "CH-1001"]);
  });

  it("trip times are read as UTC", () => {
    const row = countyReportTable([trip], { columns: ["Actual Arrival"] }, ctx).rows[0];
    expect(Object.values(row)).toEqual(["12/28/2026, 9:05 AM"]);
  });

  it("space code", () => {
    expect(["Walker", "Cane", "Wheelchair", "Stretcher", undefined].map(spaceCode)).toEqual([
      "AMB", "AMB", "WCH", "STR", "",
    ]);
  });
});

describe("vehicle equipment recorded in Fleet", () => {
  it.each([
    [{ configurationType: "Wheelchair Van" }, true],
    [{ configurationType: "Transit 250", wheelchairCapacity: 2, rampOrLift: "lift", hasSecurement: true }, true],
    [{ configurationType: "Wheelchair Van", wheelchairCapacity: 0 }, false],
    [{ configurationType: "Wheelchair Van", hasSecurement: false }, false],
    [{ configurationType: "Wheelchair Van", rampOrLift: "none" }, false],
    [{ configurationType: "Sedan" }, false],
  ])("%j carries a wheelchair: %s", (vehicle, ok) => {
    expect(vehicleFits(vehicle, "Wheelchair")).toBe(ok);
    expect(vehicleFits(vehicle, "Walker")).toBe(true);
  });
});

it("recurring dates leave out the excluded days", () => {
  const days = ["monday", "wednesday", "friday"];
  expect(generateRecurringDates("2026-12-28", "2027-01-08", days)).toHaveLength(6);
  expect(generateRecurringDates("2026-12-28", "2027-01-08", days, ["2027-01-01"])).toEqual([
    "2026-12-28", "2026-12-30", "2027-01-04", "2027-01-06", "2027-01-08",
  ]);
});

it("scopes: other leg, later trips, whole series", () => {
  const t = (_id: string, serviceDate: string, linkedLegId?: string) =>
    ({ _id, serviceDate, linkedLegId, recurringBatchId: "b" }) as any;
  const target = t("out2", "2026-12-30", "ret2");
  expect(scopesOf(target, target)).toEqual(["both", "future", "series"]);
  expect(scopesOf(target, t("ret2", "2026-12-30"))).toEqual(["both", "future", "series"]);
  expect(scopesOf(target, t("out3", "2027-01-01"))).toEqual(["future", "series"]);
  expect(scopesOf(target, t("out1", "2026-12-28"))).toEqual(["series"]);
  expect(scopesOf(target, { ...t("x", "2027-01-01"), recurringBatchId: "other" })).toEqual([]);
});
