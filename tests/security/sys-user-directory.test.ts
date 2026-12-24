// System review, group 3 (user module): staff lists, driver application
// self-update, ban. Attack cases written first; the services were then fixed
// until they pass.

type Call = { name: string; args: any[] };

/** Chainable fake of a Mongoose query that records every call. */
const makeQuery = (rows: any[], calls: Call[]) => {
  const q: any = {};
  for (const name of ["find", "where", "select", "sort", "skip", "limit", "populate", "lean"]) {
    q[name] = (...args: any[]) => (calls.push({ name, args }), q);
  }
  q.exec = async () => rows;
  q.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  q.getFilter = () => ({});
  q.model = { countDocuments: async () => rows.length };
  return q;
};

let rows: any[] = [];
let calls: Call[] = [];
const findOne = jest.fn();
const findByIdAndUpdate = jest.fn();
const findById = jest.fn();

jest.mock("../../src/app/modules/user/user.model", () => ({
  User: {
    find: (...args: any[]) => {
      calls.push({ name: "User.find", args });
      return makeQuery(rows, calls);
    },
    countDocuments: async () => 0,
    findOne: (...a: any[]) => findOne(...a),
    findById: (...a: any[]) => findById(...a),
    findByIdAndUpdate: (...a: any[]) => findByIdAndUpdate(...a),
  },
}));
jest.mock("../../src/app/modules/booking", () => ({
  Booking: { aggregate: async () => [] },
}));
jest.mock("../../src/queue/email.queue", () => ({ emailQueue: { add: jest.fn() } }));
jest.mock("../../src/helpers/dispatcherRouteCache", () => ({
  getDispatcherAllowedSet: jest.fn(async () => new Set<string>()),
  setDispatcherRoutes: jest.fn(),
}));

import { UserService } from "../../src/app/modules/user/user.service";

const SENSITIVE = [
  "tokenVersion",
  "fcmToken",
  "stripeCustomerId",
  "stripeDefaultPaymentMethodId",
  "socialId",
  "accessScope",
];

const callsOf = (name: string) => calls.filter((c) => c.name === name);
/** What Mongo would actually run: later find()/where() keys override earlier ones. */
const effectiveFilter = () =>
  Object.assign(
    {},
    ...calls
      .filter((c) => ["User.find", "find", "where"].includes(c.name))
      .map((c) => c.args[0] ?? {}),
  );
const projection = () =>
  callsOf("select")
    .map((c) => String(c.args[0]))
    .join(" ");
const lastSort = () => String(callsOf("sort").slice(-1)[0]?.args[0] ?? "");
const usedLimit = () => callsOf("limit").slice(-1)[0]?.args[0];

beforeEach(() => {
  rows = [];
  calls = [];
  findOne.mockReset();
  findByIdAndUpdate.mockReset();
  findById.mockReset();
});

const ESCALATION = {
  role: "SUPER_ADMIN",
  verified: true,
  isAdminVerifiedDriver: true,
  applicationStatus: "approved",
  isBanned: false,
  accessScope: ["/staff"],
  email: "attacker@x.io",
  password: "x",
  tokenVersion: 0,
  stripeCustomerId: "cus_x",
  isCoPayExempt: true,
};

describe("PATCH /user/driver-application (driver edits own application)", () => {
  it("can't escalate role / approve itself / change email via the body", async () => {
    findOne.mockResolvedValue({
      _id: "d1",
      driverData: { licenseImage: [] },
      toObject: () => ({ driverData: { licenseImage: [] } }),
    });
    findByIdAndUpdate.mockResolvedValue({ _id: "d1" });
    await UserService.updateDriverApplicationIntoDB({ id: "d1" } as any, {
      ...ESCALATION,
      firstName: "Ok",
      driverData: { licenseNumber: "L-1", verifiedByAdmin: true, licenseImage: ["/x"] },
    } as any);
    const set = findByIdAndUpdate.mock.calls[0][1].$set;
    for (const key of Object.keys(ESCALATION)) expect(set).not.toHaveProperty(key);
    expect(set.firstName).toBe("Ok");
    expect(set.driverData).toEqual({ licenseNumber: "L-1", licenseImage: [] });
  });
});

describe.each([
  ["driver applications", () => UserService.getAllDriverApplicationsFromDB, {
    role: "DRIVER",
    applicationStatus: { $in: ["pending", "info_requested"] },
    isAdminVerifiedDriver: false,
  }],
  // QA-18: main role DISPATCHER, or a rider/driver with it as an extra role.
  [
    "dispatchers",
    () => UserService.getAllDispatchersFromDB,
    { $and: [{ $or: [{ role: "DISPATCHER" }, { extraRoles: "DISPATCHER" }] }] },
  ],
  ["riders", () => UserService.getAllRidersFromDB, { role: "USER" }],
  ["drivers (staff)", () => (q: any) => UserService.getAllDriversFromDB(q, { role: "SUPER_ADMIN" } as any), {
    role: "DRIVER",
    isAdminVerifiedDriver: true,
  }],
] as const)("GET list: %s", (_label, getFn, base) => {
  const run = (query: Record<string, unknown>) => (getFn() as any)(query);

  it("query string can't replace the base filter (?role=SUPER_ADMIN)", async () => {
    await run({
      role: "SUPER_ADMIN",
      applicationStatus: "approved",
      isAdminVerifiedDriver: "true",
      verified: "false",
    });
    expect(effectiveFilter()).toMatchObject(base);
  });

  it("hides tokens / Stripe ids / FCM token / access scope", async () => {
    await run({});
    // The dispatcher screen shows and edits each dispatcher's accessScope.
    const hidden =
      _label === "dispatchers" ? SENSITIVE.filter((f) => f !== "accessScope") : SENSITIVE;
    for (const field of hidden) expect(projection()).toContain(`-${field}`);
  });

  it("can't filter on hidden fields (existence oracle)", async () => {
    await run({ fcmToken: "abc", stripeCustomerId: "cus_1", socialId: "s", tokenVersion: "0" });
    const filter = effectiveFilter();
    for (const field of ["fcmToken", "stripeCustomerId", "socialId", "tokenVersion"]) {
      expect(filter).not.toHaveProperty(field);
    }
  });

  it.each(["fcmToken", "-stripeCustomerId", "socialId", "accessScope", "createdAt fcmToken"])(
    "rejects sort on hidden field %s (ordering oracle)",
    async (sort) => {
      await run({ sort });
      expect(lastSort()).not.toMatch(/fcmToken|stripe|socialId|accessScope/);
    },
  );

  it("caps limit and page", async () => {
    await run({ limit: "100000", page: "1e18" });
    expect(usedLimit()).toBeLessThanOrEqual(200);
    const skip = Number(callsOf("skip").slice(-1)[0]?.args[0]);
    expect(Number.isSafeInteger(skip)).toBe(true);
    expect(skip).toBeLessThanOrEqual(200_000);
  });
});

describe("dashboard sends ?search= (not searchTerm)", () => {
  it.each([
    ["driver applications", () => UserService.getAllDriverApplicationsFromDB],
    ["dispatchers", () => UserService.getAllDispatchersFromDB],
  ] as const)("%s: ?search=bob searches instead of filtering on a 'search' field", async (_l, fn) => {
    await (fn() as any)({ search: "bob" });
    const filter = effectiveFilter();
    expect(filter).not.toHaveProperty("search");
    expect(JSON.stringify(filter)).toContain("bob");
  });
});

describe("PATCH /user/banned/:id", () => {
  const VALID = "507f1f77bcf86cd799439011";
  const lean = (doc: any) => ({ lean: () => ({ select: async () => doc }) });

  it("rejects a malformed id with 400 before touching the DB", async () => {
    await expect(
      (UserService.bannedUserAndDriverFromDB as any)('{"$ne":null}', { id: "a1", role: "SUPER_ADMIN" } as any),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(findById).not.toHaveBeenCalled();
  });

  it("a dispatcher can't ban another dispatcher", async () => {
    findById.mockReturnValue(lean({ _id: VALID, role: "DISPATCHER", isBanned: false }));
    await expect(
      (UserService.bannedUserAndDriverFromDB as any)(VALID, { id: "d9", role: "DISPATCHER" } as any),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it("nobody can ban themselves", async () => {
    findById.mockReturnValue(lean({ _id: VALID, role: "DISPATCHER", isBanned: false }));
    await expect(
      (UserService.bannedUserAndDriverFromDB as any)(VALID, { id: VALID, role: "DISPATCHER" } as any),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("response hides sensitive fields", async () => {
    findById.mockReturnValue(lean({ _id: VALID, role: "USER", isBanned: false }));
    findByIdAndUpdate.mockReturnValue({ lean: async () => ({ _id: VALID, isBanned: true }) });
    await (UserService.bannedUserAndDriverFromDB as any)(VALID, { id: "a1", role: "SUPER_ADMIN" } as any);
    const options = findByIdAndUpdate.mock.calls[0][2];
    for (const field of SENSITIVE) expect(String(options.projection)).toContain(`-${field}`);
  });
});
