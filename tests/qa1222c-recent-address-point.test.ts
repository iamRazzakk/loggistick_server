// QA 12/22 round 3, R3-1 (billing): the recent chip "6501 Iron Bridge Rd"
// priced 4.40 mi on one form and 7.02 mi, pin in the wrong place, on the next.
// A recent-address row is text + point as the client sent them; an older form
// sent a new text with the previous address's point. The server can't tell
// which text owns a point, so it (1) doesn't save two different addresses of
// one booking at one point, (2) marks a row whose point moved, and (3) tells
// the client which saved points it can use (`locationTrusted`).
let savedRows: any[] = [];
let listRows: any[] = [];
const finds: any[] = [];
const bulkWrite = jest.fn(async (..._a: any[]) => ({}));

const chain = (rows: any[]) => {
  const q: any = {};
  for (const name of ["sort", "skip", "limit", "select"]) q[name] = () => q;
  q.lean = async () => rows;
  return q;
};
jest.mock("../src/app/modules/recentAddress/recentAddress.model", () => ({
  RecentAddress: {
    bulkWrite: (...a: any[]) => bulkWrite(...a),
    deleteMany: jest.fn(async () => ({})),
    find: (filter: any) => {
      finds.push(filter);
      // Write path: rows of the booking's addresses, then the "stale" query.
      if (filter.addressKey) return chain(savedRows);
      return chain(listRows);
    },
  },
}));
const warn = jest.fn();
jest.mock("../src/shared/logger", () => ({
  logger: { warn: (...a: any[]) => warn(...a), info: jest.fn(), error: jest.fn() },
  errorLogger: { error: jest.fn() },
}));

let tripRows: any[] | Error = [];
const bookingFind = jest.fn((_filter: any) => {
  if (tripRows instanceof Error) throw tripRows;
  return chain(tripRows);
});
jest.mock("../src/app/modules/booking", () => ({
  Booking: { find: (f: any) => bookingFind(f) },
}));

import {
  metresBetween,
  RecentAddressServices,
  samePlaceText,
} from "../src/app/modules/recentAddress/recentAddress.service";
import { pastAddressUses } from "../src/app/modules/recentAddress/recentAddress.history";

const RIDER = "64b7f0c2a1b2c3d4e5f60001";
// [lng, lat]
const LORI: [number, number] = [-77.5005, 37.3772];
const IRON_BRIDGE: [number, number] = [-77.4925, 37.4302];
const HUGUENOT: [number, number] = [-77.6402, 37.5101];
const ELSEWHERE: [number, number] = [-77.41, 37.36];
const AT = new Date("2026-12-22T10:00:00Z");

const ops = () => (bulkWrite.mock.calls[0]?.[0] ?? []) as any[];
const setOf = (key: string) =>
  ops().find((op) => op.updateOne.filter.addressKey === key)?.updateOne.update.$set;

beforeEach(() => {
  savedRows = [];
  listRows = [];
  tripRows = [];
  finds.length = 0;
});

describe("helpers", () => {
  it("metresBetween: about 111 m per 0.001° of latitude", () => {
    expect(metresBetween([-77.5, 37.4], [-77.5, 37.401])).toBeGreaterThan(105);
    expect(metresBetween([-77.5, 37.4], [-77.5, 37.401])).toBeLessThan(115);
    expect(metresBetween(LORI, LORI)).toBe(0);
  });

  it.each([
    ["6501 iron bridge rd", "6501 iron bridge rd north chesterfield va 23234", true],
    ["6501 iron bridge rd", "6501 iron bridge road", true],
    ["6501 iron bridge rd", "11400 huguenot rd", false],
    ["6501 iron bridge rd", "6503 iron bridge rd", false],
  ])("samePlaceText(%j, %j) = %s", (a, b, same) => {
    expect(samePlaceText(a, b)).toBe(same);
  });
});

describe("recordAddresses (write)", () => {
  it("each row gets the point sent with its own text", async () => {
    await RecentAddressServices.recordAddresses(
      RIDER,
      [
        { address: "9901 Lori Rd", location: LORI },
        { address: undefined, location: undefined }, // no stop
        { address: "11400 Huguenot Rd", location: HUGUENOT },
      ],
      AT,
    );
    expect(ops()).toHaveLength(2);
    expect(setOf("9901 lori rd").location).toEqual(LORI);
    expect(setOf("11400 huguenot rd").location).toEqual(HUGUENOT);
  });

  it("two different addresses of one booking at one point: neither is saved", async () => {
    // The old form bug: drop-off text changed, point still the stop's.
    const n = await RecentAddressServices.recordAddresses(RIDER, [
      { address: "9901 Lori Rd", location: LORI },
      { address: "6501 Iron Bridge Rd", location: IRON_BRIDGE },
      { address: "11400 Huguenot Rd", location: [IRON_BRIDGE[0] + 0.00001, IRON_BRIDGE[1]] },
    ]);
    expect(n).toBe(1);
    expect(ops().map((op) => op.updateOne.filter.addressKey)).toEqual(["9901 lori rd"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("one place written two ways may share its point", async () => {
    await RecentAddressServices.recordAddresses(RIDER, [
      { address: "6501 Iron Bridge Rd", location: IRON_BRIDGE },
      { address: "6501 Iron Bridge Road, North Chesterfield, VA", location: IRON_BRIDGE },
    ]);
    expect(ops()).toHaveLength(2);
  });

  it("a saved address used again at the same place stays undisputed", async () => {
    savedRows = [{ addressKey: "6501 iron bridge rd", location: IRON_BRIDGE }];
    await RecentAddressServices.recordAddresses(RIDER, [
      { address: "6501 Iron Bridge Rd", location: [IRON_BRIDGE[0] + 0.0003, IRON_BRIDGE[1]] }, // ~26 m
    ]);
    expect(setOf("6501 iron bridge rd").pointDisputed).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    // Only this passenger's rows for these addresses were read.
    expect(String(finds[0].userId)).toBe(RIDER);
    expect(finds[0].addressKey).toEqual({ $in: ["6501 iron bridge rd"] });
  });

  it("a saved address that comes back somewhere else is marked, never changed silently", async () => {
    savedRows = [{ addressKey: "6501 iron bridge rd", location: IRON_BRIDGE }];
    await RecentAddressServices.recordAddresses(RIDER, [
      { address: "6501 Iron Bridge Rd", location: ELSEWHERE },
    ]);
    expect(setOf("6501 iron bridge rd")).toMatchObject({ location: ELSEWHERE, pointDisputed: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("6501 Iron Bridge Rd");
  });

  it("the next booking at the same point clears the mark", async () => {
    savedRows = [{ addressKey: "6501 iron bridge rd", location: ELSEWHERE, pointDisputed: true }];
    await RecentAddressServices.recordAddresses(RIDER, [
      { address: "6501 Iron Bridge Rd", location: ELSEWHERE },
    ]);
    expect(setOf("6501 iron bridge rd").pointDisputed).toBe(false);
  });
});

describe("getRecentAddresses (read): locationTrusted", () => {
  const row = (address: string, location: number[], extra: object = {}) => ({
    _id: address,
    address,
    addressKey: address.toLowerCase(),
    location,
    useCount: 1,
    ...extra,
  });
  const trusted = (rows: any[]) =>
    Object.fromEntries(rows.map((r) => [r.address, r.locationTrusted]));

  it("rows with their own points are trusted; the response keeps its fields", async () => {
    listRows = [row("9901 Lori Rd", LORI), row("6501 Iron Bridge Rd", IRON_BRIDGE)];
    const rows = await RecentAddressServices.getRecentAddresses(RIDER);
    expect(rows[0]).toEqual({
      _id: "9901 Lori Rd",
      address: "9901 Lori Rd",
      location: LORI,
      useCount: 1,
      locationTrusted: true,
    });
    expect(trusted(rows)).toEqual({ "9901 Lori Rd": true, "6501 Iron Bridge Rd": true });
  });

  it("a disputed row is not trusted", async () => {
    listRows = [row("6501 Iron Bridge Rd", ELSEWHERE, { pointDisputed: true })];
    const rows = await RecentAddressServices.getRecentAddresses(RIDER);
    expect(rows[0].locationTrusted).toBe(false);
    expect(rows[0]).not.toHaveProperty("pointDisputed");
    expect(rows[0].location).toEqual(ELSEWHERE);
  });

  it("two different addresses at one point: neither trusted, also when one is past the limit", async () => {
    listRows = [
      row("9901 Lori Rd", LORI),
      row("6501 Iron Bridge Rd", ELSEWHERE),
      row("11400 Huguenot Rd", ELSEWHERE),
    ];
    expect(trusted(await RecentAddressServices.getRecentAddresses(RIDER))).toEqual({
      "9901 Lori Rd": true,
      "6501 Iron Bridge Rd": false,
      "11400 Huguenot Rd": false,
    });
    // limit 2: the Huguenot row is not returned but still counts.
    expect(trusted(await RecentAddressServices.getRecentAddresses(RIDER, 2))).toEqual({
      "9901 Lori Rd": true,
      "6501 Iron Bridge Rd": false,
    });
  });

  it("R3-1: the other address was fixed by a new trip, an older trip still shows the shared point", async () => {
    // Rows now: Huguenot has its own point again, Iron Bridge still has the bad one.
    listRows = [row("11400 Huguenot Rd", HUGUENOT), row("6501 Iron Bridge Rd", ELSEWHERE)];
    const past = [
      { address: "11400 Huguenot Rd", location: HUGUENOT }, // the new trip
      { address: "11400 Huguenot Rd", location: ELSEWHERE }, // older trip, same bad point
      { address: "6501 Iron Bridge Rd", location: ELSEWHERE },
      { address: undefined, location: undefined },
    ];
    expect(trusted(await RecentAddressServices.getRecentAddresses(RIDER, undefined, past))).toEqual({
      "11400 Huguenot Rd": true,
      "6501 Iron Bridge Rd": false,
    });
    // Without the trips the bad row would be handed out as good.
    expect(trusted(await RecentAddressServices.getRecentAddresses(RIDER))).toEqual({
      "11400 Huguenot Rd": true,
      "6501 Iron Bridge Rd": true,
    });
  });

  it("one place written two ways stays trusted", async () => {
    listRows = [
      row("6501 Iron Bridge Rd", IRON_BRIDGE),
      row("6501 Iron Bridge Road North Chesterfield VA", IRON_BRIDGE),
    ];
    const rows = await RecentAddressServices.getRecentAddresses(RIDER);
    expect(rows.every((r) => r.locationTrusted)).toBe(true);
  });
});

describe("pastAddressUses (the passenger's earlier trips, read only)", () => {
  it("text + point of pickup, stop and drop-off of the passenger's latest trips", async () => {
    tripRows = [
      {
        pickupAddress: "9901 Lori Rd",
        pickupLocation: LORI,
        dropOffAddress: "6501 Iron Bridge Rd",
        dropOffLocation: ELSEWHERE,
      },
    ];
    const uses = await pastAddressUses(RIDER);
    expect(String(bookingFind.mock.calls[0][0].userId)).toBe(RIDER);
    expect(uses).toEqual([
      { address: "9901 Lori Rd", location: LORI },
      { address: undefined, location: undefined },
      { address: "6501 Iron Bridge Rd", location: ELSEWHERE },
    ]);
  });

  it("a bad id or a database error gives no trips (the list is still sent)", async () => {
    expect(await pastAddressUses("nope")).toEqual([]);
    expect(bookingFind).not.toHaveBeenCalled();
    tripRows = new Error("db down");
    expect(await pastAddressUses(RIDER)).toEqual([]);
  });
});
