// QA-17 data scope: a Chesterfield dispatcher must not see Fulton's riders,
// bookings or finance. These cover the resolver and the shared filters.

const users: Record<string, any> = {};
const counties: { _id: any; payersId?: any }[] = [];
const findById = jest.fn((id: string) => ({
  select: () => ({ lean: async () => users[String(id)] ?? null }),
}));

jest.mock("../../src/app/modules/user", () => ({
  User: { findById: (id: string) => findById(id) },
}));
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: {
    find: (f: any) => ({
      select: () => ({
        lean: async () =>
          counties.filter((c) =>
            (f.payersId.$in as any[]).some((p) => String(p) === String(c.payersId)),
          ),
      }),
    }),
  },
}));

import { Types } from "mongoose";
import {
  assertCanGrantDataScope,
  assertFundingSourceAllowed,
  assertRecordInScope,
  fundingSourceFilter,
  fundingSourceIdFilter,
  getDataScope,
  invalidateDataScope,
  isFundingSourceInScope,
  isScopeWithin,
  normalizeDataScopeSetting,
  resolveDataScopeSetting,
} from "../../src/helpers/dataScope";

const CHESTERFIELD = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6c001");
const FULTON = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6c002");
const FULTON_2 = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6c003");
const FULTON_PAYER = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6b002");

const CHESTERFIELD_DISPATCHER = "64b7f0c2a1b2c3d4e5f6a001";
const ALL_DATA_DISPATCHER = "64b7f0c2a1b2c3d4e5f6a002";
const asDispatcher = (id: string) => ({ id, role: "DISPATCHER" });

beforeEach(() => {
  invalidateDataScope();
  findById.mockClear();
  counties.length = 0;
  counties.push(
    { _id: CHESTERFIELD, payersId: new Types.ObjectId() },
    { _id: FULTON, payersId: FULTON_PAYER },
    { _id: FULTON_2, payersId: FULTON_PAYER },
  );
  for (const k of Object.keys(users)) delete users[k];
  users[CHESTERFIELD_DISPATCHER] = {
    dataScope: { all: false, countyIds: [CHESTERFIELD], payerIds: [], includePrivatePay: false },
  };
  users[ALL_DATA_DISPATCHER] = {}; // created before scopes existed
});

describe("resolving a scope", () => {
  it("no scope, all: true, Super Admin, riders and drivers are unrestricted", async () => {
    expect(await resolveDataScopeSetting(undefined)).toBeNull();
    expect(await resolveDataScopeSetting({ all: true, countyIds: [CHESTERFIELD] })).toBeNull();
    expect(await getDataScope(asDispatcher(ALL_DATA_DISPATCHER))).toBeNull();
    expect(await getDataScope({ id: CHESTERFIELD_DISPATCHER, role: "SUPER_ADMIN" })).toBeNull();
    expect(await getDataScope({ id: CHESTERFIELD_DISPATCHER, role: "USER" })).toBeNull();
    expect(await getDataScope(undefined)).toBeNull();
  });

  it("an organization reaches every Funding Source it pays for, without duplicates", async () => {
    const scope = await resolveDataScopeSetting({
      all: false,
      payerIds: [FULTON_PAYER],
      countyIds: [FULTON, CHESTERFIELD],
    });
    expect(scope!.countyIds.map(String).sort()).toEqual(
      [CHESTERFIELD, FULTON, FULTON_2].map(String).sort(),
    );
    expect(scope!.includePrivatePay).toBe(false);
  });

  it("is cached per user until invalidated", async () => {
    await getDataScope(asDispatcher(CHESTERFIELD_DISPATCHER));
    await getDataScope(asDispatcher(CHESTERFIELD_DISPATCHER));
    expect(findById).toHaveBeenCalledTimes(1);

    users[CHESTERFIELD_DISPATCHER].dataScope.countyIds = [FULTON];
    invalidateDataScope(CHESTERFIELD_DISPATCHER);
    const scope = await getDataScope(asDispatcher(CHESTERFIELD_DISPATCHER));
    expect(scope!.countyIds.map(String)).toEqual([String(FULTON)]);
  });
});

describe("filters", () => {
  const chesterfieldOnly = { countyIds: [CHESTERFIELD], includePrivatePay: false };
  const withPrivatePay = { countyIds: [CHESTERFIELD], includePrivatePay: true };

  it("unrestricted adds no condition", () => {
    expect(fundingSourceFilter(null)).toEqual({});
    expect(fundingSourceIdFilter(null)).toEqual({});
  });

  it("limits a Funding Source field; private pay adds null (also matches a missing field)", () => {
    expect(fundingSourceFilter(chesterfieldOnly)).toEqual({ countyId: { $in: [CHESTERFIELD] } });
    expect(fundingSourceFilter(withPrivatePay, "county")).toEqual({
      county: { $in: [CHESTERFIELD, null] },
    });
    expect(fundingSourceIdFilter(chesterfieldOnly)).toEqual({ _id: { $in: [CHESTERFIELD] } });
  });

  it("checks one record, populated or not", () => {
    expect(isFundingSourceInScope(chesterfieldOnly, CHESTERFIELD)).toBe(true);
    expect(isFundingSourceInScope(chesterfieldOnly, { _id: CHESTERFIELD, name: "C" })).toBe(true);
    expect(isFundingSourceInScope(chesterfieldOnly, String(FULTON))).toBe(false);
    expect(isFundingSourceInScope(chesterfieldOnly, null)).toBe(false);
    expect(isFundingSourceInScope(withPrivatePay, undefined)).toBe(true);
    expect(isFundingSourceInScope(null, FULTON)).toBe(true);
  });

  it("a record outside the scope is 404; choosing an outside Funding Source is 403", () => {
    expect(() => assertRecordInScope(chesterfieldOnly, FULTON, "Booking not found")).toThrow(
      expect.objectContaining({ statusCode: 404, message: "Booking not found" }),
    );
    expect(() => assertRecordInScope(chesterfieldOnly, CHESTERFIELD)).not.toThrow();
    expect(() => assertFundingSourceAllowed(chesterfieldOnly, FULTON)).toThrow(
      expect.objectContaining({ statusCode: 403 }),
    );
    expect(() => assertFundingSourceAllowed(chesterfieldOnly, null)).toThrow(/Private pay/);
  });
});

describe("granting scopes", () => {
  it("compares scopes", () => {
    const c = { countyIds: [CHESTERFIELD], includePrivatePay: false };
    const cf = { countyIds: [CHESTERFIELD, FULTON], includePrivatePay: false };
    expect(isScopeWithin(c, cf)).toBe(true);
    expect(isScopeWithin(cf, c)).toBe(false);
    expect(isScopeWithin(null, c)).toBe(false); // "all data" is wider than any scope
    expect(isScopeWithin(c, null)).toBe(true);
    expect(isScopeWithin({ ...c, includePrivatePay: true }, cf)).toBe(false);
  });

  it("normalizes input: all by default, an empty restricted scope is refused", () => {
    expect(normalizeDataScopeSetting(undefined)).toEqual({
      all: true,
      payerIds: [],
      countyIds: [],
      includePrivatePay: false,
    });
    const s = normalizeDataScopeSetting({
      all: false,
      countyIds: [String(CHESTERFIELD), String(CHESTERFIELD), "nope"] as any,
    });
    expect(s.countyIds!.map(String)).toEqual([String(CHESTERFIELD)]);
    expect(() => normalizeDataScopeSetting({ all: false })).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
  });

  it("a scoped user can't give more than their own scope; Super Admin can", async () => {
    const fulton = { all: false, countyIds: [FULTON] };
    await expect(
      assertCanGrantDataScope(asDispatcher(CHESTERFIELD_DISPATCHER), fulton),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      assertCanGrantDataScope(asDispatcher(CHESTERFIELD_DISPATCHER), {
        all: false,
        countyIds: [CHESTERFIELD],
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertCanGrantDataScope({ id: CHESTERFIELD_DISPATCHER, role: "SUPER_ADMIN" }, fulton),
    ).resolves.toBeUndefined();
    await expect(
      assertCanGrantDataScope(asDispatcher(ALL_DATA_DISPATCHER), fulton),
    ).resolves.toBeUndefined();
  });
});

describe("pages that need all data (System Logs)", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const requireAllDataScope = require("../../src/app/middlewares/requireAllDataScope").default;
  const run = async (user: any) => {
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();
    await requireAllDataScope({ user } as any, res, next);
    return { passed: next.mock.calls.length === 1 && next.mock.calls[0].length === 0, res };
  };

  it("scoped staff are refused; all-data staff and Super Admin pass", async () => {
    const scoped = await run(asDispatcher(CHESTERFIELD_DISPATCHER));
    expect(scoped.passed).toBe(false);
    expect(scoped.res.status).toHaveBeenCalledWith(403);
    expect((await run(asDispatcher(ALL_DATA_DISPATCHER))).passed).toBe(true);
    expect((await run({ id: CHESTERFIELD_DISPATCHER, role: "SUPER_ADMIN" })).passed).toBe(true);
  });
});
