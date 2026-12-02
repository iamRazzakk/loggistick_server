// Driver applications module: GET /applications/drivers (admin + dispatcher)
// and PATCH /applications/:id (super admin). Attack cases written first, then
// the service was fixed until they pass.

type Call = { name: string; args: any[] };

/** Chainable fake of a Mongoose query that records every call. */
const makeQuery = (rows: any[], calls: Call[]) => {
  const q: any = {};
  for (const name of ["find", "select", "sort", "skip", "limit", "populate", "lean"]) {
    q[name] = (...args: any[]) => (calls.push({ name, args }), q);
  }
  q.exec = async () => rows;
  q.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  q.getFilter = () => ({});
  q.model = { countDocuments: async () => rows.length };
  return q;
};

let userRows: any[] = [];
let userCalls: Call[] = [];
let assignRows: any[] = [];
let assignCalls: Call[] = [];
const findOneAndUpdate = jest.fn();

jest.mock("../../src/app/modules/user", () => ({
  User: {
    find: (...args: any[]) => {
      userCalls.push({ name: "User.find", args });
      return makeQuery(userRows, userCalls);
    },
    findOneAndUpdate: (...a: any[]) => findOneAndUpdate(...a),
    findByIdAndUpdate: (...a: any[]) => findOneAndUpdate(...a),
  },
}));
jest.mock("../../src/app/modules/vehicleassign", () => ({
  VehicleAssign: {
    find: (...args: any[]) => {
      assignCalls.push({ name: "VehicleAssign.find", args });
      return makeQuery(assignRows, assignCalls);
    },
  },
}));

import { ApplicationsServices } from "../../src/app/modules/applications/applications.service";

const SENSITIVE = [
  "password",
  "tokenVersion",
  "fcmToken",
  "stripeCustomerId",
  "stripeDefaultPaymentMethodId",
  "socialId",
  "accessScope",
];

const callsOf = (calls: Call[], name: string) => calls.filter((c) => c.name === name);
const projectionOf = (calls: Call[]) =>
  callsOf(calls, "select")
    .map((c) => String(c.args[0]))
    .join(" ");
const sortOf = (calls: Call[]) => String(callsOf(calls, "sort").slice(-1)[0]?.args[0] ?? "");

beforeEach(() => {
  userRows = [];
  userCalls = [];
  assignRows = [];
  assignCalls = [];
  findOneAndUpdate.mockReset();
});

describe("GET /applications/drivers", () => {
  it("never returns tokens / Stripe ids / FCM token to a dispatcher", async () => {
    await ApplicationsServices.getAllDriverFromDB({});
    const projection = projectionOf(userCalls);
    for (const field of SENSITIVE) {
      expect(projection).toContain(`-${field}`);
    }
  });

  it.each([
    "fcmToken",
    "-stripeCustomerId",
    "socialId",
    "password",
    "tokenVersion",
    "driverData.licenseNumber",
    "createdAt fcmToken",
  ])("rejects sort on a hidden field (ordering oracle): %s", async (sort) => {
    await ApplicationsServices.getAllDriverFromDB({ sort });
    const used = sortOf(userCalls);
    expect(used).not.toMatch(/fcmToken|stripe|socialId|password|tokenVersion|license/);
    expect(used).toMatch(/createdAt/);
  });

  it("keeps an allowed sort and adds a stable _id tie-breaker", async () => {
    await ApplicationsServices.getAllDriverFromDB({ sort: "firstName" });
    expect(sortOf(userCalls)).toBe("firstName _id");
  });

  it("caps page so skip cannot explode (deep-pagination DoS)", async () => {
    await ApplicationsServices.getAllDriverFromDB({ page: "1e18", limit: "200" });
    const skip = Number(callsOf(userCalls, "skip")[0].args[0]);
    expect(Number.isSafeInteger(skip)).toBe(true);
    expect(skip).toBeLessThanOrEqual(200_000);
  });

  it.each([
    [{ limit: "100000" }, 200],
    [{ limit: "-5" }, 10],
    [{ limit: "abc" }, 10],
    [{ limit: ["1", "2"] }, 10],
  ])("bounds limit %j -> %i", async (query, expected) => {
    await ApplicationsServices.getAllDriverFromDB(query);
    expect(callsOf(userCalls, "limit")[0].args[0]).toBe(expected);
  });

  it("ignores operator / array search terms (NoSQL injection)", async () => {
    await ApplicationsServices.getAllDriverFromDB({ searchTerm: { $ne: null } });
    await ApplicationsServices.getAllDriverFromDB({ searchTerm: ["a", "b"] });
    // only the base filter: no $or search clause was added
    expect(callsOf(userCalls, "find")).toHaveLength(0);
  });

  it("only lists approved + verified drivers, whatever the query says", async () => {
    await ApplicationsServices.getAllDriverFromDB({
      role: "SUPER_ADMIN",
      applicationStatus: "pending",
      isAdminVerifiedDriver: "false",
    });
    expect(userCalls[0].args[0]).toEqual({
      role: "DRIVER",
      isAdminVerifiedDriver: true,
      applicationStatus: "approved",
    });
  });

  it("does one batched assignment query (no N+1) and picks the newest vehicle", async () => {
    userRows = [{ _id: "d1" }, { _id: "d2" }];
    // returned oldest -> newest, so the newest one must win for d1
    assignRows = [
      { _id: "a-old", driverId: "d1", assignedAt: new Date("2026-01-01") },
      { _id: "a-new", driverId: "d1", assignedAt: new Date("2026-06-01") },
    ];
    const { data } = (await ApplicationsServices.getAllDriverFromDB({})) as { data: any[] };
    expect(callsOf(assignCalls, "VehicleAssign.find")).toHaveLength(1);
    expect(callsOf(assignCalls, "VehicleAssign.find")[0].args[0]).toEqual({
      driverId: { $in: ["d1", "d2"] },
    });
    expect(callsOf(assignCalls, "sort")[0].args[0]).toEqual({ assignedAt: 1, _id: 1 });
    expect(data[0].vehicleAssign._id).toBe("a-new");
    expect(data[1].vehicleAssign).toBeNull();
  });
});

describe("PATCH /applications/:id", () => {
  const VALID_ID = "507f1f77bcf86cd799439011";
  const leanResult = (doc: any) => ({ lean: async () => doc });

  it.each(["not-an-id", "", "{\"$ne\":null}"])("rejects bad id %j with 400", async (id) => {
    await expect(
      ApplicationsServices.updateDriverApplicationsStatusToDB(id, {
        applicationStatus: "approved",
      } as any),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each(["hacked", "pending", "", undefined, { $ne: "x" }])(
    "rejects applicationStatus %j with 400",
    async (applicationStatus) => {
      await expect(
        ApplicationsServices.updateDriverApplicationsStatusToDB(VALID_ID, {
          applicationStatus,
        } as any),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    },
  );

  it("only touches DRIVER accounts (can't flag an admin or rider)", async () => {
    findOneAndUpdate.mockReturnValue(leanResult({ _id: VALID_ID }));
    await ApplicationsServices.updateDriverApplicationsStatusToDB(VALID_ID, {
      applicationStatus: "approved",
    } as any);
    expect(findOneAndUpdate.mock.calls[0][0]).toEqual({ _id: VALID_ID, role: "DRIVER" });
  });

  it("writes only the two status fields; extra body keys are dropped", async () => {
    findOneAndUpdate.mockReturnValue(leanResult({ _id: VALID_ID }));
    await ApplicationsServices.updateDriverApplicationsStatusToDB(VALID_ID, {
      applicationStatus: "approved",
      isAdminVerifiedDriver: false,
      role: "SUPER_ADMIN",
      accessScope: ["/staff"],
      $set: { role: "SUPER_ADMIN" },
    } as any);
    expect(findOneAndUpdate.mock.calls[0][1]).toEqual({
      $set: { applicationStatus: "approved", isAdminVerifiedDriver: true },
    });
  });

  it("rejected always means not verified", async () => {
    findOneAndUpdate.mockReturnValue(leanResult({ _id: VALID_ID }));
    await ApplicationsServices.updateDriverApplicationsStatusToDB(VALID_ID, {
      applicationStatus: "rejected",
      isAdminVerifiedDriver: true,
    } as any);
    expect(findOneAndUpdate.mock.calls[0][1]).toEqual({
      $set: { applicationStatus: "rejected", isAdminVerifiedDriver: false },
    });
  });

  it("runs validators and hides sensitive fields in the response", async () => {
    findOneAndUpdate.mockReturnValue(leanResult({ _id: VALID_ID }));
    await ApplicationsServices.updateDriverApplicationsStatusToDB(VALID_ID, {
      applicationStatus: "approved",
    } as any);
    const options = findOneAndUpdate.mock.calls[0][2];
    expect(options).toMatchObject({ new: true, runValidators: true });
    for (const field of SENSITIVE) {
      expect(String(options.projection)).toContain(`-${field}`);
    }
  });

  it("404 when the id is not a driver", async () => {
    findOneAndUpdate.mockReturnValue(leanResult(null));
    await expect(
      ApplicationsServices.updateDriverApplicationsStatusToDB(VALID_ID, {
        applicationStatus: "approved",
      } as any),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
