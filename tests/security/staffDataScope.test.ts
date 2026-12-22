// QA-17 data scope on staff accounts: setting a scope, and a scoped admin
// can't see or widen staff outside their own scope.

const CHESTERFIELD = "64b7f0c2a1b2c3d4e5f6c001";
const FULTON = "64b7f0c2a1b2c3d4e5f6c002";
const CHESTERFIELD_PAYER = "64b7f0c2a1b2c3d4e5f6b001";
const FULTON_PAYER = "64b7f0c2a1b2c3d4e5f6b002";
const SCOPED_ADMIN = "64b7f0c2a1b2c3d4e5f6a001";
const TARGET = "64b7f0c2a1b2c3d4e5f6a009";

const stored: Record<string, any> = {};
const findOne = jest.fn((_q: any) => ({
  select: () => ({ populate: () => ({ lean: async () => stored[TARGET] }) }),
}));
const findOneAndUpdate = jest.fn((_q: any, update: any) => ({
  select: async () => ({ ...stored[TARGET], ...update }),
}));
jest.mock("../../src/app/modules/user/user.model", () => ({
  User: {
    findById: (id: string) => ({
      select: () => ({ lean: async () => stored[String(id)] ?? null }),
    }),
    findOne: (q: any) => findOne(q),
    findOneAndUpdate: (...a: any[]) => (findOneAndUpdate as any)(...a),
  },
}));
const counties = [
  { _id: CHESTERFIELD, payersId: CHESTERFIELD_PAYER },
  { _id: FULTON, payersId: FULTON_PAYER },
];
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: {
    find: (f: any) => ({
      select: () => ({
        lean: async () =>
          f.payersId?.$in
            ? counties.filter((c) => f.payersId.$in.map(String).includes(c.payersId))
            : counties,
      }),
    }),
    countDocuments: async (f: any) =>
      counties.filter((c) => f._id.$in.map(String).includes(c._id)).length,
  },
  Payers: {
    countDocuments: async (f: any) =>
      [CHESTERFIELD_PAYER, FULTON_PAYER].filter((p) => f._id.$in.map(String).includes(p)).length,
  },
}));
const systemLog = jest.fn(async (..._a: any[]) => null);
jest.mock("../../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: (...a: any[]) => systemLog(...a) },
}));
jest.mock("../../src/queue/email.queue", () => ({ emailQueue: { add: jest.fn() } }));
jest.mock("../../src/redis/redis.service", () => ({ redisService: { post: jest.fn() } }));
jest.mock("../../src/app/modules/role", () => ({ Role: { findById: jest.fn() } }));
const allowed = new Set<string>(["/staff", "/bookings"]);
jest.mock("../../src/helpers/dispatcherRouteCache", () => ({
  getDispatcherAllowedSet: jest.fn(async () => allowed),
  resolveDispatcherPermissions: jest.fn(async () => [...allowed]),
  setDispatcherRoutes: jest.fn(),
}));

import { Types } from "mongoose";
import { invalidateDataScope } from "../../src/helpers/dataScope";
import {
  staffVisibilityFilter,
  updateDispatcherAccessIntoDB,
} from "../../src/app/modules/user/user.dispatcher.service";

const SUPER = { id: "64b7f0c2a1b2c3d4e5f6a0ff", role: "SUPER_ADMIN" };
const scopedAdmin = { id: SCOPED_ADMIN, role: "DISPATCHER" };

beforeEach(() => {
  jest.clearAllMocks();
  invalidateDataScope();
  stored[SCOPED_ADMIN] = {
    dataScope: { all: false, countyIds: [CHESTERFIELD], payerIds: [], includePrivatePay: false },
  };
  stored[TARGET] = { _id: TARGET, email: "t@logiss.test", accessScope: ["/bookings"] };
});

describe("staff visibility", () => {
  it("Super Admin and unscoped staff see every staff user", async () => {
    expect(await staffVisibilityFilter(SUPER)).toEqual({});
    stored[SCOPED_ADMIN] = {};
    expect(await staffVisibilityFilter(scopedAdmin)).toEqual({});
  });

  it("a scoped admin sees themselves and staff inside their scope only", async () => {
    const filter: any = await staffVisibilityFilter(scopedAdmin);
    expect(String(filter.$or[0]._id)).toBe(SCOPED_ADMIN);
    const inside = filter.$or[1];
    expect(inside["dataScope.all"]).toBe(false);
    expect(inside["dataScope.countyIds"].$not.$elemMatch.$nin.map(String)).toEqual([CHESTERFIELD]);
    // Only the payer whose every Funding Source is inside (Chesterfield's).
    expect(inside["dataScope.payerIds"].$not.$elemMatch.$nin.map(String)).toEqual([
      CHESTERFIELD_PAYER,
    ]);
    expect(inside["dataScope.includePrivatePay"]).toEqual({ $ne: true });
  });

  it("access changes look the target up through the same filter (outside = not found)", async () => {
    stored[TARGET] = undefined;
    await expect(
      updateDispatcherAccessIntoDB(TARGET, { accessScope: ["/bookings"] }, scopedAdmin),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(JSON.stringify(findOne.mock.calls[0][0])).toContain("dataScope.countyIds");
  });
});

describe("setting a data scope", () => {
  it("Super Admin restricts a user to Chesterfield; logged before/after", async () => {
    const result: any = await updateDispatcherAccessIntoDB(
      TARGET,
      { accessScope: ["/bookings"], dataScope: { all: false, countyIds: [CHESTERFIELD] as any } },
      SUPER,
    );
    expect(result.dataScope.all).toBe(false);
    expect(result.dataScope.countyIds.map(String)).toEqual([CHESTERFIELD]);
    const log = systemLog.mock.calls[0][0] as any;
    const change = log.changes.find((c: any) => c.field === "dataScope");
    expect(change).toEqual({
      field: "dataScope",
      before: "all data",
      after: { organizations: [], fundingSources: [CHESTERFIELD], privatePay: false },
    });
  });

  it("left out, the scope is not touched", async () => {
    await updateDispatcherAccessIntoDB(TARGET, { accessScope: ["/bookings"] }, SUPER);
    expect(findOneAndUpdate.mock.calls[0][1]).not.toHaveProperty("dataScope");
  });

  it("a scoped admin can't give Fulton, all data, or private pay", async () => {
    for (const dataScope of [
      { all: false, countyIds: [FULTON] },
      { all: false, payerIds: [FULTON_PAYER] },
      { all: true },
      { all: false, countyIds: [CHESTERFIELD], includePrivatePay: true },
    ]) {
      await expect(
        updateDispatcherAccessIntoDB(
          TARGET,
          { accessScope: ["/bookings"], dataScope: dataScope as any },
          scopedAdmin,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("a scoped admin can give their own Funding Source", async () => {
    await updateDispatcherAccessIntoDB(
      TARGET,
      { accessScope: ["/bookings"], dataScope: { all: false, countyIds: [CHESTERFIELD] as any } },
      scopedAdmin,
    );
    expect(findOneAndUpdate).toHaveBeenCalled();
  });

  it("unknown Funding Source ids are refused", async () => {
    await expect(
      updateDispatcherAccessIntoDB(
        TARGET,
        {
          accessScope: ["/bookings"],
          dataScope: { all: false, countyIds: [new Types.ObjectId()] },
        },
        SUPER,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});
