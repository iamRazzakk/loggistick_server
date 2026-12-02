// GROUP 4 (fleet): driver ratings, vehicle assignments, vehicles.
// Attack cases written first against the old code, then the services fixed.

type Call = { name: string; args: any[] };

/** Chainable fake of a Mongoose query that records every call. */
const makeQuery = (result: any, calls: Call[]) => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate", "lean"]) {
    q[name] = (...args: any[]) => (calls.push({ name, args }), q);
  }
  q.exec = async () => result;
  q.then = (res: any, rej: any) => Promise.resolve(result).then(res, rej);
  q.getFilter = () => ({});
  q.model = { countDocuments: async () => (Array.isArray(result) ? result.length : 0) };
  return q;
};

const calls: Call[] = [];
const callsOf = (name: string) => calls.filter((c) => c.name === name);

const VALID = "507f1f77bcf86cd799439011";
const OTHER = "507f1f77bcf86cd799439022";
const DRIVER = "507f1f77bcf86cd799439033";
const VEHICLE = "507f1f77bcf86cd799439044";

// ---- module mocks -------------------------------------------------------
const bookingFindById = jest.fn();
jest.mock("../../src/app/modules/booking", () => ({
  Booking: { findById: (...a: any[]) => bookingFindById(...a) },
}));

const rating: Record<string, jest.Mock> = {
  create: jest.fn(async (doc: any) => ({ _id: "r1", ...doc })),
  exists: jest.fn(async () => null),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(async () => ({})),
  find: jest.fn(),
  aggregate: jest.fn(async () => []),
};
jest.mock("../../src/app/modules/driverrating/driverrating.model", () => ({
  Driverrating: rating,
}));
jest.mock("../../src/app/modules/driverrating", () => ({ Driverrating: rating }));

const assign: Record<string, jest.Mock> = {
  create: jest.fn(async (doc: any) => ({ _id: "a1", ...doc })),
  exists: jest.fn(async () => null),
  findOne: jest.fn(() => ({ lean: async () => null })),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(async () => ({ _id: "a1" })),
  findByIdAndDelete: jest.fn(),
  deleteMany: jest.fn(async () => ({ deletedCount: 0 })),
  find: jest.fn(),
};
jest.mock("../../src/app/modules/vehicleassign/vehicleassign.model", () => ({
  VehicleAssign: assign,
}));
jest.mock("../../src/app/modules/vehicleassign", () => ({ VehicleAssign: assign }));

const userExists: jest.Mock = jest.fn(async () => ({ _id: DRIVER }));
jest.mock("../../src/app/modules/user", () => ({
  User: { exists: (...a: any[]) => (userExists as any)(...a) },
}));

const vehicle: Record<string, jest.Mock> = {
  exists: jest.fn(async () => ({ _id: VEHICLE })),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(() => ({ lean: async () => ({ _id: VEHICLE }) })),
  findByIdAndDelete: jest.fn(() => ({ lean: async () => ({ _id: VEHICLE }) })),
};
jest.mock("../../src/app/modules/vehicle/vehicle.model", () => ({ Vehicle: vehicle }));
jest.mock("../../src/app/modules/vehicle", () => ({ Vehicle: vehicle }));
jest.mock("../../src/redis/redis.service", () => ({
  redisService: { del: jest.fn(), get: jest.fn(), post: jest.fn() },
}));
jest.mock("../../src/helpers/vehicleAssignHelper", () => ({
  attachAssignedDriver: async (v: any[]) => v,
}));

import { DriverratingServices as RSvc } from "../../src/app/modules/driverrating/driverrating.service";
import { VehicleAssignServices as ASvc } from "../../src/app/modules/vehicleassign/vehicleassign.service";
import { VehicleServices as VSvc } from "../../src/app/modules/vehicle/vehicle.service";
// any-typed so attack inputs compile against both the old and new signatures
const DriverratingServices: any = RSvc;
const VehicleAssignServices: any = ASvc;
const VehicleServices: any = VSvc;

const rider = { id: VALID, role: "USER" };
const admin = { id: OTHER, role: "SUPER_ADMIN" };

beforeEach(() => {
  jest.clearAllMocks();
  calls.length = 0;
  bookingFindById.mockReturnValue({
    lean: async () => ({
      _id: VALID,
      userId: VALID,
      driverId: DRIVER,
      bookingStatus: "completed",
    }),
  });
  rating.exists.mockResolvedValue(null);
  assign.exists.mockResolvedValue(null);
  assign.findOne.mockReturnValue({ lean: async () => null });
  userExists.mockResolvedValue({ _id: DRIVER });
  vehicle.exists.mockResolvedValue({ _id: VEHICLE });
});

// =========================================================================
describe("ratings", () => {
  it("cannot rate the same trip twice", async () => {
    rating.exists.mockResolvedValue({ _id: "r0" } as any);
    await expect(
      DriverratingServices.createDriverRatingIntoDB(
        { tripId: VALID, rating: 5, comment: "x" } as any,
        rider,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(rating.create).not.toHaveBeenCalled();
  });

  it("a duplicate-key race is reported as 409, not 500", async () => {
    rating.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
    await expect(
      DriverratingServices.createDriverRatingIntoDB(
        { tripId: VALID, rating: 5, comment: "x" } as any,
        rider,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each([0, 6, -1, 4.5, 1e9, "abc", null])("rejects rating %p", async (value) => {
    await expect(
      DriverratingServices.createDriverRatingIntoDB(
        { tripId: VALID, rating: value, comment: "x" } as any,
        rider,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(rating.create).not.toHaveBeenCalled();
  });

  it("rejects an out-of-range rating on update too", async () => {
    rating.findById.mockReturnValue({
      select: () => ({ lean: async () => ({ userId: VALID }) }),
    });
    await expect(
      DriverratingServices.updateDriverRatingIntoDB(VALID, { rating: 100 } as any, rider),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(rating.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it("a rider can't read another rider's rating (and its trip)", async () => {
    rating.findById.mockReturnValue(
      makeQuery({ _id: VALID, userId: OTHER, driverId: DRIVER }, calls),
    );
    await expect(
      DriverratingServices.getSingleDriverRatingFromDB(VALID, rider as any),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("never populates the whole booking of a rating", async () => {
    rating.findById.mockReturnValue(
      makeQuery({ _id: VALID, userId: VALID, driverId: DRIVER }, calls),
    );
    await DriverratingServices.getSingleDriverRatingFromDB(VALID, rider as any);
    const populate = JSON.stringify(callsOf("populate").map((c) => c.args));
    expect(populate).toMatch(/tripId/);
    // tripId must come with an explicit field list (no pickup/dropoff/payment data)
    const tripPop = callsOf("populate")
      .flatMap((c) => (Array.isArray(c.args[0]) ? c.args[0] : [c.args[0]]))
      .find((p: any) => p?.path === "tripId");
    expect(tripPop?.select).toBeTruthy();
    expect(String(tripPop.select)).not.toMatch(/pickup|dropoff|price|payment/i);
  });

  it.each(["not-an-id", '{"$ne":null}'])("400 on bad rating id %p", async (id) => {
    await expect(
      DriverratingServices.getSingleDriverRatingFromDB(id, admin as any),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("GET /ratings uses ?driverId (the route has no :id) and validates it", async () => {
    await expect(
      DriverratingServices.getAllDriverRatingsFromDB({ driverId: "nope" }, undefined as any),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

// =========================================================================
describe("vehicle assignments", () => {
  it("stores the real admin as assignedBy (user.id, not undefined userId)", async () => {
    await VehicleAssignServices.createVehicleAssignIntoDB(admin as any, {
      driverId: DRIVER,
      vehicleId: VEHICLE,
    } as any);
    expect(String(assign.create.mock.calls[0][0].assignedBy)).toBe(OTHER);
  });

  it("drops body fields other than driverId / vehicleId", async () => {
    await VehicleAssignServices.createVehicleAssignIntoDB(admin as any, {
      driverId: DRIVER,
      vehicleId: VEHICLE,
      _id: VALID,
      assignedBy: VALID,
      assignedAt: "1999-01-01",
    } as any);
    const doc = assign.create.mock.calls[0][0];
    expect(Object.keys(doc).sort()).toEqual(["assignedAt", "assignedBy", "driverId", "vehicleId"]);
    expect(String(doc.assignedBy)).toBe(OTHER);
    expect(new Date(doc.assignedAt).getFullYear()).not.toBe(1999);
  });

  it("only a DRIVER account can get a vehicle", async () => {
    userExists.mockResolvedValue(null as any);
    await expect(
      VehicleAssignServices.createVehicleAssignIntoDB(admin as any, {
        driverId: DRIVER,
        vehicleId: VEHICLE,
      } as any),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(JSON.stringify(userExists.mock.calls[0])).toContain("DRIVER");
  });

  it("a vehicle already assigned to another driver can't be assigned again", async () => {
    assign.exists.mockResolvedValue({ _id: "a0" } as any);
    await expect(
      VehicleAssignServices.createVehicleAssignIntoDB(admin as any, {
        driverId: DRIVER,
        vehicleId: VEHICLE,
      } as any),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(assign.create).not.toHaveBeenCalled();
  });

  it.each([
    [{ driverId: "x", vehicleId: VEHICLE }],
    [{ driverId: DRIVER, vehicleId: { $ne: null } }],
  ])("400 on bad ids %j", async (body) => {
    await expect(
      VehicleAssignServices.createVehicleAssignIntoDB(admin as any, body as any),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("list: one rating aggregate for the page, no query per row (N+1)", async () => {
    const rows = [1, 2, 3].map((n) => ({
      toObject: () => ({ _id: `a${n}`, driverId: { _id: `507f1f77bcf86cd79943900${n}` }, vehicleId: {} }),
      _id: `a${n}`,
      driverId: { _id: `507f1f77bcf86cd79943900${n}` },
    }));
    assign.find.mockReturnValue(makeQuery(rows, calls));
    rating.aggregate.mockResolvedValue([{ _id: "507f1f77bcf86cd799439001", averageRating: 4 }] as any);
    rating.find.mockReturnValue(makeQuery([], calls));
    const { data } = await VehicleAssignServices.getAllVehicleAssignsFromDB({});
    expect(rating.find).not.toHaveBeenCalled();
    expect(rating.aggregate).toHaveBeenCalledTimes(1);
    expect((data[0] as any).driverId.averageRating).toBe(4);
    expect((data[1] as any).driverId.averageRating).toBe(0);
  });

  it("list: a deleted driver (null populate) doesn't crash the page", async () => {
    const rows = [{ toObject: () => ({ _id: "a1", driverId: null }), _id: "a1", driverId: null }];
    assign.find.mockReturnValue(makeQuery(rows, calls));
    rating.find.mockReturnValue(makeQuery([], calls));
    await expect(VehicleAssignServices.getAllVehicleAssignsFromDB({})).resolves.toBeTruthy();
  });

  it("list: searchTerm doesn't run a regex on the ObjectId path (CastError)", async () => {
    assign.find.mockReturnValue(makeQuery([], calls));
    await VehicleAssignServices.getAllVehicleAssignsFromDB({ searchTerm: "abc" });
    expect(JSON.stringify(callsOf("find"))).not.toMatch(/driverId\._id/);
  });

  it("single: the driver is populated with public fields only", async () => {
    assign.findById.mockReturnValue(makeQuery({ _id: "a1", driverId: { _id: DRIVER } }, calls));
    await VehicleAssignServices.getSingleVehicleAssignFromDB(VALID);
    const pops = callsOf("populate").flatMap((c) =>
      Array.isArray(c.args[0]) ? c.args[0] : [c.args[0]],
    );
    const driverPop = pops.find((p: any) => p?.path === "driverId");
    expect(driverPop?.select).toBeTruthy();
    expect(String(driverPop.select)).not.toMatch(/fcmToken|stripe|tokenVersion|password/);
  });

  it("update writes only driverId / vehicleId", async () => {
    assign.findById.mockReturnValue({
      lean: async () => ({ _id: VALID, driverId: DRIVER, vehicleId: VEHICLE }),
    });
    await VehicleAssignServices.updateVehicleAssignIntoDB(VALID, {
      driverId: DRIVER,
      assignedBy: VALID,
      assignedAt: "1999-01-01",
      _id: OTHER,
    } as any);
    expect(assign.findByIdAndUpdate.mock.calls[0][1]).toEqual({ $set: { driverId: DRIVER } });
  });

  it.each(["bad", '{"$ne":null}'])("400 on bad assignment id %p", async (id) => {
    await expect(VehicleAssignServices.getSingleVehicleAssignFromDB(id)).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(VehicleAssignServices.deleteVehicleAssignFromDB(id)).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

// =========================================================================
describe("vehicles", () => {
  it("deleting a vehicle also removes its assignments (no dangling refs)", async () => {
    await VehicleServices.deleteVehicleFromDB(VEHICLE);
    expect(assign.deleteMany).toHaveBeenCalledWith({ vehicleId: VEHICLE });
  });

  it("update keeps only vehicle fields and runs validators", async () => {
    await VehicleServices.updateVehicleInDB(VEHICLE, {
      odometer: 10,
      _id: VALID,
      createdAt: "1999-01-01",
      $where: "1",
    } as any);
    const [, update, options] = vehicle.findByIdAndUpdate.mock.calls[0] as any[];
    expect(update).toEqual({ $set: { odometer: 10 } });
    expect(options).toMatchObject({ runValidators: true });
  });

  it.each(["bad", '{"$ne":null}'])("400 on bad vehicle id %p", async (id) => {
    await expect(VehicleServices.getSingleVehicleFromDB(id)).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(VehicleServices.deleteVehicleFromDB(id)).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});
