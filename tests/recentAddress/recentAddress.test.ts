// Client request 2026-12-14: address history. Each passenger's recent
// pickup / drop-off addresses, newest first, no duplicates.

type Call = { name: string; args: any[] };
let calls: Call[] = [];
let staleRows: any[] = [];
let listRows: any[] = [];

const chain = (rows: any[], label: string) => {
  const q: any = {};
  for (const name of ["sort", "skip", "limit", "select"]) {
    q[name] = (...args: any[]) => (calls.push({ name: `${label}.${name}`, args }), q);
  }
  q.lean = async () => rows;
  return q;
};

const bulkWrite = jest.fn(async (..._a: any[]) => ({}));
const deleteMany = jest.fn(async (..._a: any[]) => ({}));
let findMode: "stale" | "list" = "stale";
jest.mock("../../src/app/modules/recentAddress/recentAddress.model", () => ({
  RecentAddress: {
    bulkWrite: (...a: any[]) => bulkWrite(...a),
    deleteMany: (...a: any[]) => deleteMany(...a),
    find: (...a: any[]) => {
      calls.push({ name: "find", args: a });
      return findMode === "stale" ? chain(staleRows, "stale") : chain(listRows, "list");
    },
  },
}));

import {
  normalizeAddress,
  RECENT_ADDRESS_KEEP,
  RECENT_ADDRESS_LIMIT,
  RecentAddressServices,
  toAddressUse,
} from "../../src/app/modules/recentAddress/recentAddress.service";

const RIDER = "64b7f0c2a1b2c3d4e5f60001";
const HOME: [number, number] = [-77.59, 37.42];
const CLINIC: [number, number] = [-77.43, 37.54];
const AT = new Date("2026-12-14T10:00:00Z");

beforeEach(() => {
  calls = [];
  staleRows = [];
  listRows = [];
  findMode = "stale";
  jest.clearAllMocks();
});

const ops = () => (bulkWrite.mock.calls[0]?.[0] ?? []) as any[];

describe("normalizeAddress / toAddressUse", () => {
  it.each([
    ["123  Main St., Chester , VA", "123 main st chester va"],
    ["123 main st, chester, va", "123 main st chester va"],
    ["  Apt #4, 9 Oak Rd ", "apt 4 9 oak rd"],
  ])("%j → %j", (raw, key) => {
    expect(normalizeAddress(raw)).toBe(key);
  });

  it("keeps the text as typed (spaces tidied), cut at 300 characters", () => {
    expect(toAddressUse({ address: "  9  Oak Rd  ", location: HOME })).toEqual({
      address: "9 Oak Rd",
      addressKey: "9 oak rd",
      location: HOME,
    });
    expect(toAddressUse({ address: "x".repeat(400), location: HOME })!.address).toHaveLength(300);
  });

  it.each([
    [{ address: "", location: HOME }],
    [{ address: "   ", location: HOME }],
    [{ address: ".,;", location: HOME }],
    [{ address: 42, location: HOME }],
    [{ address: { $ne: "" }, location: HOME }],
    [{ address: "9 Oak Rd" }],
    [{ address: "9 Oak Rd", location: [] }],
    [{ address: "9 Oak Rd", location: [1] }],
    [{ address: "9 Oak Rd", location: [1, 2, 3] }],
    [{ address: "9 Oak Rd", location: ["1", "2"] }],
    [{ address: "9 Oak Rd", location: [NaN, 1] }],
    [{ address: "9 Oak Rd", location: [200, 1] }],
    [{ address: "9 Oak Rd", location: [1, 95] }],
  ])("not listable: %j", (use) => {
    expect(toAddressUse(use as any)).toBeNull();
  });
});

describe("recordAddresses", () => {
  it("one upsert per address, keyed by passenger + normalised text", async () => {
    const n = await RecentAddressServices.recordAddresses(
      RIDER,
      [
        { address: "9 Oak Rd, Chester", location: HOME },
        { address: "VCU Clinic", location: CLINIC },
      ],
      AT,
    );
    expect(n).toBe(2);
    expect(ops()).toHaveLength(2);
    const first = ops()[0].updateOne;
    expect(String(first.filter.userId)).toBe(RIDER);
    expect(first.filter.addressKey).toBe("9 oak rd chester");
    expect(first.update).toEqual({
      $set: { address: "9 Oak Rd, Chester", location: HOME, lastUsedAt: AT, pointDisputed: false },
      $inc: { useCount: 1 },
    });
    expect(first.upsert).toBe(true);
    expect(bulkWrite.mock.calls[0][1]).toEqual({ ordered: false });
  });

  it("the same address twice in one booking (round trip back home) is one row", async () => {
    await RecentAddressServices.recordAddresses(RIDER, [
      { address: "9 Oak Rd", location: HOME },
      { address: "9 OAK RD.", location: HOME },
    ]);
    expect(ops()).toHaveLength(1);
  });

  it("missing stop / no text (old app version) is skipped, nothing written if none left", async () => {
    expect(
      await RecentAddressServices.recordAddresses(RIDER, [
        { address: undefined, location: HOME },
        { address: undefined, location: undefined },
      ]),
    ).toBe(0);
    expect(bulkWrite).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("a bad passenger id writes nothing", async () => {
    for (const id of [undefined, null, "", "nope", { $ne: null }]) {
      expect(
        await RecentAddressServices.recordAddresses(id, [{ address: "9 Oak Rd", location: HOME }]),
      ).toBe(0);
    }
    expect(bulkWrite).not.toHaveBeenCalled();
  });

  it(`keeps only the newest ${RECENT_ADDRESS_KEEP} per passenger`, async () => {
    staleRows = [{ _id: "old1" }, { _id: "old2" }];
    await RecentAddressServices.recordAddresses(RIDER, [{ address: "9 Oak Rd", location: HOME }]);
    const skip = calls.find((c) => c.name === "stale.skip");
    expect(skip?.args[0]).toBe(RECENT_ADDRESS_KEEP);
    expect(calls.find((c) => c.name === "stale.sort")?.args[0]).toEqual({ lastUsedAt: -1, _id: -1 });
    expect(deleteMany).toHaveBeenCalledWith({ _id: { $in: ["old1", "old2"] } });
  });

  it("nothing past the limit: no delete", async () => {
    await RecentAddressServices.recordAddresses(RIDER, [{ address: "9 Oak Rd", location: HOME }]);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("a database error never fails the booking", async () => {
    bulkWrite.mockRejectedValueOnce(new Error("db down"));
    await expect(
      RecentAddressServices.recordAddresses(RIDER, [{ address: "9 Oak Rd", location: HOME }]),
    ).resolves.toBe(0);
  });
});

describe("getRecentAddresses", () => {
  beforeEach(() => {
    findMode = "list";
  });

  it("newest first, own passenger only, default limit", async () => {
    listRows = [{ address: "9 Oak Rd", addressKey: "9 oak rd", location: HOME }];
    const rows = await RecentAddressServices.getRecentAddresses(RIDER);
    expect(rows).toEqual([{ address: "9 Oak Rd", location: HOME, locationTrusted: true }]);
    expect(String(calls[0].args[0].userId)).toBe(RIDER);
    expect(calls.find((c) => c.name === "list.sort")?.args[0]).toEqual({ lastUsedAt: -1, _id: -1 });
    // All kept rows are read (shared points are checked over every row).
    expect(calls.find((c) => c.name === "list.limit")?.args[0]).toBe(RECENT_ADDRESS_KEEP);
    expect(calls.find((c) => c.name === "list.select")?.args[0]).toBe(
      "address addressKey location lastUsedAt useCount pointDisputed",
    );
  });

  it.each([
    ["3", 3],
    [5, 5],
    ["999", RECENT_ADDRESS_LIMIT],
    ["0", RECENT_ADDRESS_LIMIT],
    ["-2", RECENT_ADDRESS_LIMIT],
    ["abc", RECENT_ADDRESS_LIMIT],
    [undefined, RECENT_ADDRESS_LIMIT],
  ])("limit %j → %d", async (limit, expected) => {
    listRows = Array.from({ length: 25 }, (_, i) => ({
      address: `${i + 1} Oak Rd`,
      addressKey: `${i + 1} oak rd`,
      location: [-77.59 + i * 0.01, 37.42],
    }));
    const rows = await RecentAddressServices.getRecentAddresses(RIDER, limit);
    expect(rows).toHaveLength(expected);
    expect(rows[0].address).toBe("1 Oak Rd");
  });

  it.each(["nope", "", "{\"$ne\":null}", "123456789012"])("bad id %j → 400", async (id) => {
    await expect(RecentAddressServices.getRecentAddresses(id)).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});
