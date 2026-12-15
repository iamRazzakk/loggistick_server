// QA-15: dispatch map positions are real and carry their time; old = "last known".
const NOW = Date.parse("2026-12-15T15:00:00Z");
let drivers: any[] = [];
let trips: any[] = [];
let onDuty = new Set<string>();
let kept: Record<string, any> = {};
const lean = (rows: any) => ({ select: () => ({ limit: () => ({ lean: async () => rows }), lean: async () => rows }) });
jest.mock("../../src/app/modules/user", () => ({ User: { find: () => lean(drivers) } }));
jest.mock("../../src/app/modules/booking", () => ({ Booking: { find: () => lean(trips) } }));
jest.mock("../../src/app/modules/driverduty", () => ({ isDriverOnDuty: async (id: string) => onDuty.has(id) }));
jest.mock("../../src/app/modules/drivertracking/drivertracking.cache", () => ({
  readLastKeptPoint: async (id: string) => kept[id] ?? null,
}));

import { getLiveDrivers } from "../../src/app/modules/drivertracking/drivertracking.live";

beforeEach(() => {
  drivers = [
    { _id: "d1", firstName: "Ana", lastName: "Lee" },
    { _id: "d2", firstName: "Ben" },
    { _id: "d3", firstName: "Off" },
  ];
  trips = [];
  onDuty = new Set(["d1", "d2"]);
  kept = {};
});

it("lists on-duty drivers with their newest fix and its age", async () => {
  kept.d1 = { lat: 37.5, lng: -77.6, t: NOW - 5 * 60 * 1000 };
  trips = [
    { _id: "b1", driverId: "d1", bookingStatus: "in-progress", driverLastLocation: { lat: 37.51, lng: -77.61, at: new Date(NOW - 20 * 1000) }, pickupAddress: "400 Southlake Blvd" },
  ];
  const out = await getLiveDrivers(NOW);
  const ana = out.drivers.find((d: any) => d.driverId === "d1") as any;
  expect(ana.location).toMatchObject({ lat: 37.51, lng: -77.61, ageSeconds: 20, live: true });
  expect(ana.trip).toMatchObject({ bookingId: "b1", status: "in-progress", pickupAddress: "400 Southlake Blvd" });
  expect(out.drivers.map((d: any) => d.driverId).sort()).toEqual(["d1", "d2"]);
});

it("an old position is last known (never shown as live); none is null", async () => {
  kept.d1 = { lat: 37.5, lng: -77.6, t: NOW - 10 * 60 * 1000 };
  const out = await getLiveDrivers(NOW);
  const ana = out.drivers.find((d: any) => d.driverId === "d1") as any;
  expect(ana.location).toMatchObject({ live: false, ageSeconds: 600 });
  expect((out.drivers.find((d: any) => d.driverId === "d2") as any).location).toBeNull();
});

it("a driver off duty but still on a trip is listed", async () => {
  onDuty = new Set();
  trips = [{ _id: "b2", driverId: "d3", bookingStatus: "trip-started" }];
  const out = await getLiveDrivers(NOW);
  expect(out.drivers.map((d: any) => d.driverId)).toEqual(["d3"]);
});
