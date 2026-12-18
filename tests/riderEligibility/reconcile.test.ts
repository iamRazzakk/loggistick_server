// QA-01 / QA-02 Rev4 (client retest 2026-12-17): an existing rider and an
// approved passenger record that were never linked. Editing the record must
// try the match again, and staff can link by hand with a reason.

let records: any[] = [];
let users: any[] = [];
const systemLog = jest.fn(async (..._a: any[]) => null);

const val = (doc: any, k: string) => doc[k];
const cond = (doc: any, k: string, v: any): boolean => {
  if (k === "$or") return v.some((c: any) => match(doc, c));
  if (k === "$and") return v.every((c: any) => match(doc, c));
  const d = val(doc, k);
  if (v instanceof RegExp) return typeof d === "string" && v.test(d);
  if (v && typeof v === "object" && "$in" in v) return v.$in.map(String).includes(String(d));
  if (v && typeof v === "object" && "$ne" in v) return String(d) !== String(v.$ne);
  if (v === null) return d == null;
  return String(d) === String(v);
};
const match = (doc: any, filter: any): boolean =>
  Object.entries(filter).every(([k, v]) => cond(doc, k, v));

const query = (rows: any) => {
  const q: any = {};
  for (const n of ["select", "populate", "sort", "skip", "limit"]) q[n] = () => q;
  q.lean = async () => rows;
  q.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  return q;
};

/** A stored record that also behaves like a mongoose document. */
const asDoc = (r: any) => {
  const methods = {
    get: (k: string) => r[k],
    set: (o: any) => Object.assign(r, o),
    save: async () => r,
    toObject: () => ({ ...r }),
  };
  for (const [k, fn] of Object.entries(methods))
    Object.defineProperty(r, k, { value: fn, enumerable: false, configurable: true });
  return r;
};

const applyUpdate = (doc: any, u: any) => {
  Object.assign(doc, u.$set ?? {});
  if (u.$push?.history) (doc.history ??= []).push(u.$push.history);
};

jest.mock("../../src/app/modules/riderEligibility/riderEligibility.model", () => ({
  ELIGIBILITY_STATUSES: ["active", "suspended", "revoked", "expired"],
  RiderEligibility: {
    find: (f: any) => query(records.filter((r) => match(r, f))),
    findOne: (f: any) => query(records.find((r) => match(r, f)) ?? null),
    findById: (id: any) => query(records.find((r) => String(r._id) === String(id)) ?? null),
    exists: async (f: any) => (records.some((r) => match(r, f)) ? { _id: 1 } : null),
    updateOne: async (f: any, u: any) => {
      const r = records.find((x) => match(x, f));
      if (!r) return { modifiedCount: 0 };
      applyUpdate(r, u);
      return { modifiedCount: 1 };
    },
  },
}));
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: { findById: () => query(null) },
}));
jest.mock("../../src/app/modules/user", () => ({
  User: {
    find: (f: any) => query(users.filter((u) => match(u, f))),
    findOne: (f: any) => query(users.find((u) => match(u, f)) ?? null),
    updateOne: async (f: any, u: any) => {
      const doc = users.find((x) => match(x, f));
      if (doc) applyUpdate(doc, u);
      return { modifiedCount: doc ? 1 : 0 };
    },
  },
}));
jest.mock("../../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: (...a: any[]) => systemLog(...a) },
  collectSystemLogChanges: (b: any, a: any, fields: string[]) =>
    fields.filter((f) => String(b[f]) !== String(a[f])).map((f) => ({ field: f, before: b[f], after: a[f] })),
}));
jest.mock("../../src/util/businessTime", () => ({ businessToday: () => "2026-12-18" }));

import { Types } from "mongoose";
import { normalizePhone, phoneKeyOf } from "../../src/app/modules/riderEligibility/riderEligibility.parse";
import {
  linkExistingRiders,
  mismatchesOf,
  RiderEligibilityServices,
} from "../../src/app/modules/riderEligibility/riderEligibility.service";

const CHESTERFIELD = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6c001");
const FULTON = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6f001");
const RIDER = new Types.ObjectId("64b7f0c2a1b2c3d4e5f60001");
const OTHER = new Types.ObjectId("64b7f0c2a1b2c3d4e5f60002");
const STAFF = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "SUPER_ADMIN", email: "admin@x.io" };

const rec = (over: any = {}) =>
  asDoc({
    _id: new Types.ObjectId(),
    countyId: CHESTERFIELD,
    authorizationId: "1212",
    authorizationKey: "1212",
    firstName: "Kabir",
    lastName: "Tester",
    dateOfBirth: "1987-11-12",
    phone: "+18045550101",
    email: "kabir@example.com",
    status: "active",
    linkedUserId: null,
    history: [],
    ...over,
  });

const rider = (over: any = {}) => ({
  _id: RIDER,
  role: "USER",
  firstName: "Kabir",
  lastName: "Tester",
  email: "kabir@example.com",
  contact: "+18045550101",
  dateOfBirth: new Date("1986-12-30T00:00:00.000Z"),
  authorizationID: "1211",
  county: CHESTERFIELD,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  records = [];
  users = [];
});

describe("phone format", () => {
  it.each([
    ["804-555-0101", "+18045550101"],
    ["(804) 555 0101", "+18045550101"],
    ["1 804 555 0101", "+18045550101"],
    ["+1 804 555 0101", "+18045550101"],
    ["0044 7911 123456", "+447911123456"],
    ["", ""],
    ["call office", "call office"],
  ])("%j → %j", (input, out) => expect(normalizePhone(input)).toBe(out));

  it("compares with and without +1", () => {
    expect(phoneKeyOf("8045550101")).toBe(phoneKeyOf("+18045550101"));
  });
});

describe("editing an approved record tries the existing-rider match again", () => {
  it("correcting the Authorization ID and date of birth links the rider (Rev4 evidence G)", async () => {
    const r = rec();
    records = [r];
    users = [rider()];
    // Before: 1212 / 1987-11-12 vs rider 1211 / 1986-12-30 → no link.
    expect(await linkExistingRiders(String(CHESTERFIELD), [r._id])).toBe(0);

    const out: any = await RiderEligibilityServices.update(
      String(r._id),
      { authorizationId: "1211", dateOfBirth: "1986-12-30" },
      STAFF as any,
    );
    expect(String(out.linkedUserId)).toBe(String(RIDER));
    expect(r.authorizationKey).toBe("1211");
    expect(r.history.map((h: any) => h.action)).toEqual(["edited", "linked"]);
  });

  it("a date of birth that still differs stays unlinked", async () => {
    const r = rec();
    records = [r];
    users = [rider()];
    const out: any = await RiderEligibilityServices.update(String(r._id), { authorizationId: "1211" }, STAFF as any);
    expect(out.linkedUserId).toBeNull();
  });

  it("phone is stored in the rider-account format", async () => {
    const r = rec({ phone: "" });
    records = [r];
    await RiderEligibilityServices.update(String(r._id), { phone: "804 555 0199" }, STAFF as any);
    expect(r.phone).toBe("+18045550199");
  });

  it("a rider without a Funding Source is linked and gets this one", async () => {
    const r = rec({ authorizationId: "1211", authorizationKey: "1211", dateOfBirth: "1986-12-30" });
    records = [r];
    users = [rider({ county: null })];
    expect(await linkExistingRiders(String(CHESTERFIELD), [r._id])).toBe(1);
    expect(String(users[0].county)).toBe(String(CHESTERFIELD));
  });

  it("a rider of another Funding Source is not linked automatically", async () => {
    const r = rec({ authorizationId: "1211", authorizationKey: "1211", dateOfBirth: "1986-12-30" });
    records = [r];
    users = [rider({ county: FULTON })];
    expect(await linkExistingRiders(String(CHESTERFIELD), [r._id])).toBe(0);
  });
});

describe("differences between record and rider", () => {
  it("lists ID, date of birth and Funding Source; same phone with/without +1 is not a difference", () => {
    const m = mismatchesOf(rec({ phone: "8045550101" }), rider({ county: FULTON }) as any);
    expect(m.map((x) => x.field)).toEqual(["authorizationId", "dateOfBirth", "fundingSource"]);
    expect(m[0]).toEqual({ field: "authorizationId", record: "1212", rider: "1211" });
  });

  it("blank values on either side are not differences", () => {
    const m = mismatchesOf(
      rec({ authorizationId: "1211", dateOfBirth: "", phone: "", email: "" }),
      rider({ county: null }) as any,
    );
    expect(m).toEqual([]);
  });
});

describe("staff link (reconcile)", () => {
  it("candidates: finds the rider by email / name and shows the differences", async () => {
    const r = rec();
    records = [r];
    users = [rider(), { ...rider({ _id: OTHER, lastName: "Somebody", email: "x@y.z", authorizationID: "9", contact: "+12025550000" }) }];
    const out = await RiderEligibilityServices.reconcileCandidates(String(r._id));
    expect(out.candidates.map((c) => String(c._id))).toEqual([String(RIDER)]);
    expect(out.candidates[0].mismatches.map((x) => x.field)).toEqual(["authorizationId", "dateOfBirth"]);
    expect(out.candidates[0].linkedToAuthorizationId).toBeNull();
  });

  it("candidates: staff search by full name", async () => {
    const r = rec({ lastName: "Different", email: "", phone: "", authorizationId: "777", authorizationKey: "777" });
    records = [r];
    users = [rider()];
    const out = await RiderEligibilityServices.reconcileCandidates(String(r._id), "kabir tester");
    expect(out.candidates).toHaveLength(1);
  });

  it("needs a reason", async () => {
    const r = rec();
    records = [r];
    users = [rider()];
    await expect(RiderEligibilityServices.linkRider(String(r._id), String(RIDER), " ", STAFF as any)).rejects.toThrow(
      /reason/i,
    );
    expect(r.linkedUserId).toBeNull();
  });

  it("links, keeps the account, records the reviewed differences and logs it", async () => {
    const r = rec();
    records = [r];
    users = [rider()];
    const out: any = await RiderEligibilityServices.linkRider(
      String(r._id),
      String(RIDER),
      "Verified with county referral by phone",
      STAFF as any,
    );
    expect(String(r.linkedUserId)).toBe(String(RIDER));
    expect(out.mismatches.map((m: any) => m.field)).toEqual(["authorizationId", "dateOfBirth"]);
    const h = r.history[r.history.length - 1];
    expect(h).toMatchObject({ action: "linked", to: String(RIDER) });
    expect(h.reason).toMatch(/Verified with county referral by phone \(reviewed differences: authorizationId, dateOfBirth\)/);
    // The rider takes the record's Funding Source + ID; nothing else changes.
    expect(users[0].authorizationID).toBe("1212");
    expect(users[0].email).toBe("kabir@example.com");
    expect(systemLog).toHaveBeenCalledTimes(1);
    expect((systemLog.mock.calls[0] as any)[0]).toMatchObject({ module: "riders", entityId: String(RIDER) });
  });

  it("a record linked to someone else → conflict", async () => {
    const r = rec({ linkedUserId: OTHER });
    records = [r];
    users = [rider()];
    await expect(
      RiderEligibilityServices.linkRider(String(r._id), String(RIDER), "checked", STAFF as any),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("a rider already linked to another record of this Funding Source → conflict", async () => {
    const r = rec();
    records = [r, rec({ authorizationId: "1211", authorizationKey: "1211", linkedUserId: RIDER })];
    users = [rider()];
    await expect(
      RiderEligibilityServices.linkRider(String(r._id), String(RIDER), "checked", STAFF as any),
    ).rejects.toThrow(/already linked to Authorization ID 1211/);
  });

  it("only rider accounts can be linked", async () => {
    const r = rec();
    records = [r];
    users = [rider({ role: "DRIVER" })];
    await expect(
      RiderEligibilityServices.linkRider(String(r._id), String(RIDER), "checked", STAFF as any),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
