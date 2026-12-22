// QA 12/22 round 6 #1: a trip opened by id (from a notification) must carry
// the rider, mobility and funding source like the Trip History list does.
// Riders and drivers keep the id-only response their apps read.
const populated: any[] = [];
const BOOKING = "64b7f0c2a1b2c3d4e5f6b001";
const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const DRIVER = "64b7f0c2a1b2c3d4e5f60003";

const doc = () => ({
  _id: BOOKING,
  userId: RIDER,
  driverId: null,
  mobilityRequirements: "64b7f0c2a1b2c3d4e5f6d001",
  bookingStatus: "completed",
  serviceDate: "2026-12-20",
  pickupTime: "10:00 AM",
});

jest.mock("../src/app/modules/booking/booking.model", () => ({
  Booking: {
    findById: () => {
      const q: any = {};
      q.populate = (arg: any) => (populated.push(arg), q);
      q.select = () => q;
      q.lean = async () => doc();
      return q;
    },
    countDocuments: jest.fn(async () => 0),
  },
}));
jest.mock("../src/helpers/dataScope", () => ({
  getDataScope: jest.fn(async () => null),
  isFundingSourceInScope: () => true,
  andInScope: (f: any) => f,
  fundingSourceFilter: () => ({}),
}));
jest.mock("../src/app/modules/user", () => ({ assertRiderInScope: jest.fn() }));
jest.mock("../src/app/modules/driverrating", () => ({
  Driverrating: { aggregate: async () => [] },
}));

import { getBookingByIdFromDB } from "../src/app/modules/booking/booking.read.service";

const paths = () =>
  populated.flatMap((p) => (Array.isArray(p) ? p : [p])).map((p: any) => p.path);

beforeEach(() => {
  populated.length = 0;
});

describe("GET /booking/:id populates what the trip panel shows", () => {
  it.each(["SUPER_ADMIN", "DISPATCHER"])("%s gets rider, mobility, payer, county and driver", async (role) => {
    await getBookingByIdFromDB(BOOKING, { id: "64b7f0c2a1b2c3d4e5f6a001", role } as any);
    expect(paths()).toEqual(
      expect.arrayContaining(["driverId", "userId", "mobilityRequirements", "payerSource", "countyId"]),
    );
    const rider = populated
      .flatMap((p) => (Array.isArray(p) ? p : [p]))
      .find((p: any) => p.path === "userId");
    // Name, phone (contact), email and date of birth (age) for the panel.
    for (const f of ["firstName", "lastName", "contact", "email", "dateOfBirth"]) {
      expect(rider.select.split(" ")).toContain(f);
    }
  });

  it("a rider opening their own trip keeps the id-only rider (owner check unchanged)", async () => {
    const res: any = await getBookingByIdFromDB(BOOKING, { id: RIDER, role: "USER" } as any);
    expect(paths()).toEqual(["driverId"]);
    expect(res.userId).toBe(RIDER);
  });

  it("a driver who is not on the trip is still refused", async () => {
    await expect(
      getBookingByIdFromDB(BOOKING, { id: DRIVER, role: "DRIVER" } as any),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});
