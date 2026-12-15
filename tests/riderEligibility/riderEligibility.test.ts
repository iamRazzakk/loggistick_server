// QA-01 / QA-02 (client register 2026-12-14): each Funding Source's approved
// passenger list, Authorization ID checks at sign-up and at booking.

let records: any[] = [];
let counties: any[] = [];
let users: any[] = [];
const bulkWrite = jest.fn(async (..._a: any[]) => ({}));

const match = (doc: any, filter: any): boolean =>
  Object.entries(filter).every(([k, v]: [string, any]) => {
    if (v && typeof v === "object" && "$in" in v) return v.$in.map(String).includes(String(doc[k]));
    if (v && typeof v === "object" && "$ne" in v) return String(doc[k]) !== String(v.$ne);
    if (v === null) return doc[k] == null;
    return String(doc[k]) === String(v);
  });

const query = (rows: any[]) => {
  const q: any = {};
  for (const n of ["select", "populate", "sort", "skip", "limit"]) q[n] = () => q;
  q.lean = async () => rows;
  q.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  return q;
};

jest.mock("../../src/app/modules/riderEligibility/riderEligibility.model", () => ({
  ELIGIBILITY_STATUSES: ["active", "suspended", "revoked", "expired"],
  RiderEligibility: {
    find: (f: any) => query(records.filter((r) => match(r, f))),
    findOne: (f: any) => query(records.find((r) => match(r, f)) ?? null),
    exists: async (f: any) => (records.some((r) => match(r, f)) ? { _id: 1 } : null),
    updateOne: async (f: any, u: any) => {
      const r = records.find((x) => match(x, f));
      if (!r) return { modifiedCount: 0 };
      Object.assign(r, u.$set);
      return { modifiedCount: 1 };
    },
    bulkWrite: (...a: any[]) => bulkWrite(...a),
  },
}));
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: { findById: (id: any) => query(counties.find((c) => String(c._id) === String(id)) ?? null) },
}));
jest.mock("../../src/app/modules/user", () => ({
  User: { find: () => query(users) },
}));
jest.mock("../../src/util/businessTime", () => ({ businessToday: () => "2026-12-15" }));

import { Types } from "mongoose";
import {
  authorizationKeyOf,
  mapHeaders,
  parseCsv,
  parseStatus,
  parseUsDate,
  toParsedRows,
} from "../../src/app/modules/riderEligibility/riderEligibility.parse";
import {
  claimForUser,
  effectiveStatusOf,
  eligibilityViolation,
  RiderEligibilityServices,
  verifyForSignup,
} from "../../src/app/modules/riderEligibility/riderEligibility.service";

const CHESTERFIELD = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6c001");
const FULTON = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6f001");
const RIDER = new Types.ObjectId("64b7f0c2a1b2c3d4e5f60001");
const OTHER = new Types.ObjectId("64b7f0c2a1b2c3d4e5f60002");

const rec = (over: any = {}) => ({
  _id: new Types.ObjectId(),
  countyId: CHESTERFIELD,
  authorizationId: "DEMO-00001",
  authorizationKey: "DEMO-00001",
  firstName: "Jane",
  lastName: "Doe",
  dateOfBirth: "1950-03-04",
  status: "active",
  linkedUserId: null,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  counties = [
    { _id: CHESTERFIELD, name: "Chesterfield County", isActive: true, eligibility: { authorizationIdRequired: true } },
    { _id: FULTON, name: "Fulton County Senior Services (Demo)", isActive: true, eligibility: { authorizationIdRequired: true } },
  ];
  records = [
    rec(),
    rec({ authorizationId: "DEMO-00002", authorizationKey: "DEMO-00002", lastName: "Roe", status: "suspended" }),
  ];
  users = [];
});

describe("parsing", () => {
  it("reads quoted CSV with commas, escaped quotes and CRLF", () => {
    expect(parseCsv('﻿a,b\r\n"Doe, Jane","say ""hi"""\r\n\r\n')).toEqual([
      ["a", "b"],
      ["Doe, Jane", 'say "hi"'],
    ]);
  });

  it.each([
    ["03/04/1950", "1950-03-04"],
    ["3/4/50", "1950-03-04"],
    ["1950-03-04", "1950-03-04"],
    ["12/31/2026", "2026-12-31"],
    ["", ""],
    ["31/12/2026", null],
    ["02/30/2026", null],
    ["soon", null],
  ])("US date %j → %j", (raw, out) => {
    expect(parseUsDate(raw)).toBe(out);
  });

  it("reads Excel dates and serial numbers", () => {
    expect(parseUsDate(new Date(Date.UTC(1950, 2, 4)))).toBe("1950-03-04");
    expect(parseUsDate(18326)).toBe("1950-03-04");
  });

  it.each([
    ["Active", "active"],
    ["APPROVED", "active"],
    ["On Hold", "suspended"],
    ["Terminated", "revoked"],
    ["expired", "expired"],
    ["", ""],
    ["maybe", null],
  ])("status %j → %j", (raw, out) => {
    expect(parseStatus(raw)).toBe(out);
  });

  it("maps common header spellings", () => {
    const map = mapHeaders(["Auth ID", "Last Name", "First Name", "DOB", "Phone Number", "Expiration Date", "Status"]);
    expect([...map.values()]).toEqual([
      "authorizationId", "lastName", "firstName", "dateOfBirth", "phone", "validTo", "status",
    ]);
  });

  it("maps an 'Eligibility' column to status (client sample file)", () => {
    const map = mapHeaders(["Authorization ID", "Last Name", "Eligibility"]);
    expect(map.get(2)).toBe("status");
  });

  it("manual mapping wins over guessing", () => {
    const map = mapHeaders(["Case #", "Surname"], { authorizationId: "Case #" });
    expect(map.get(0)).toBe("authorizationId");
    expect(map.get(1)).toBe("lastName");
  });

  it("splits a full-name column and flags bad rows", () => {
    const { rows, missingColumns } = toParsedRows([
      ["Authorization ID", "Name", "DOB", "Status"],
      ["DEMO-1", "Doe, Jane", "03/04/1950", "Active"],
      ["DEMO-2", "John Q Public", "", ""],
      ["", "No Id", "13/45/2000", "maybe"],
    ]);
    expect(missingColumns).toEqual([]);
    expect(rows[0]).toMatchObject({ row: 2, lastName: "Doe", firstName: "Jane", dateOfBirth: "1950-03-04", status: "active", errors: [] });
    expect(rows[1]).toMatchObject({ lastName: "Public", firstName: "John Q", status: "" });
    expect(rows[2].errors).toEqual([
      "Authorization ID is missing",
      "Date of birth is not a valid date (use MM/DD/YYYY)",
      'Status "maybe" is not understood (use Active, Suspended, Revoked or Expired)',
    ]);
  });

  it("reports a file without an Authorization ID or last name column", () => {
    expect(toParsedRows([["Foo", "Bar"], ["1", "2"]]).missingColumns).toEqual(["Authorization ID", "Last Name"]);
  });

  it("Authorization ID key ignores case and spaces", () => {
    expect(authorizationKeyOf(" demo- 00001 ")).toBe("DEMO-00001");
  });
});

describe("effective status", () => {
  it.each([
    [{ status: "active" }, "active"],
    [{ status: "active", validTo: "2026-12-14" }, "expired"],
    [{ status: "active", validTo: "2026-12-15" }, "active"],
    [{ status: "active", validFrom: "2026-12-16" }, "not_yet_valid"],
    [{ status: "suspended", validTo: "2027-01-01" }, "suspended"],
  ])("%j → %s", (r, out) => {
    expect(effectiveStatusOf(r as any)).toBe(out);
  });
});

describe("sign-up check (verifyForSignup)", () => {
  const ok = { countyId: String(CHESTERFIELD), authorizationId: "demo-00001", lastName: "DOE", dateOfBirth: "1950-03-04T00:00:00.000Z" };

  it("DEMO-00001 under Chesterfield with matching identity → record to link", async () => {
    const r = await verifyForSignup(ok);
    expect(r?.authorizationId).toBe("DEMO-00001");
  });

  it("DEMO-00001 under Fulton → rejected (not on that list)", async () => {
    await expect(verifyForSignup({ ...ok, countyId: String(FULTON) })).rejects.toThrow(
      /not on the approved passenger list for Fulton County Senior Services \(Demo\)/,
    );
  });

  it("unknown ID → rejected", async () => {
    await expect(verifyForSignup({ ...ok, authorizationId: "NOPE-1" })).rejects.toThrow(/Authorization ID is not on the approved/);
  });

  it("DEMO-00002 suspended → rejected", async () => {
    await expect(verifyForSignup({ ...ok, authorizationId: "DEMO-00002", lastName: "Roe" })).rejects.toThrow(/suspended/);
  });

  it.each([["revoked", /revoked/], ["expired", /expired/]])("%s → rejected", async (status, msg) => {
    records[0].status = status;
    await expect(verifyForSignup(ok)).rejects.toThrow(msg);
  });

  it("end date passed → rejected as expired", async () => {
    records[0].validTo = "2026-12-01";
    await expect(verifyForSignup(ok)).rejects.toThrow(/expired/);
  });

  it("wrong last name or date of birth → rejected", async () => {
    await expect(verifyForSignup({ ...ok, lastName: "Smith" })).rejects.toThrow(/does not match/);
    await expect(verifyForSignup({ ...ok, dateOfBirth: "1951-03-04T00:00:00.000Z" })).rejects.toThrow(/does not match/);
  });

  it("already linked to another account → rejected; own account is fine", async () => {
    records[0].linkedUserId = OTHER;
    await expect(verifyForSignup(ok)).rejects.toThrow(/already linked/);
    await expect(verifyForSignup({ ...ok, forUserId: OTHER })).resolves.toBeTruthy();
  });

  it("staff entry: empty date of birth is not compared, a wrong one is", async () => {
    await expect(verifyForSignup({ ...ok, dateOfBirth: undefined, byStaff: true })).resolves.toBeTruthy();
    await expect(verifyForSignup({ ...ok, dateOfBirth: undefined })).rejects.toThrow(/does not match/);
    await expect(
      verifyForSignup({ ...ok, dateOfBirth: "1960-01-01", byStaff: true }),
    ).rejects.toThrow(/does not match/);
  });

  it("required Funding Source and no ID → rejected", async () => {
    await expect(verifyForSignup({ ...ok, authorizationId: "" })).rejects.toThrow(/Authorization ID is required for Chesterfield County/);
  });

  it("Funding Source without a required ID and no list match → allowed, nothing linked", async () => {
    counties[0].eligibility.authorizationIdRequired = false;
    await expect(verifyForSignup({ ...ok, authorizationId: "" })).resolves.toBeNull();
    await expect(verifyForSignup({ ...ok, authorizationId: "FREE-TEXT" })).resolves.toBeNull();
  });

  it("no Funding Source yet → nothing to link; a broken id → rejected", async () => {
    await expect(verifyForSignup({ ...ok, countyId: "" })).resolves.toBeNull();
    await expect(verifyForSignup({ ...ok, countyId: "abc" })).rejects.toThrow(/select your Funding Source/);
  });

  it("claim links once; a second account cannot claim the same record", async () => {
    expect(await claimForUser(records[0]._id, RIDER)).toBe(true);
    expect(String(records[0].linkedUserId)).toBe(String(RIDER));
    expect(await claimForUser(records[0]._id, OTHER)).toBe(false);
  });
});

describe("booking check (eligibilityViolation)", () => {
  const ches = () => counties[0];

  it("linked, active → allowed", async () => {
    records[0].linkedUserId = RIDER;
    expect(await eligibilityViolation(String(RIDER), ches(), "2026-12-20")).toBe("");
  });

  it("no record for this Funding Source → blocked", async () => {
    records[0].linkedUserId = RIDER;
    expect(await eligibilityViolation(String(RIDER), counties[1], "2026-12-20")).toMatch(
      /not on the approved passenger list for Fulton/,
    );
  });

  it("suspended after sign-up → blocked; reactivated → allowed", async () => {
    records[0].linkedUserId = RIDER;
    records[0].status = "suspended";
    expect(await eligibilityViolation(String(RIDER), ches(), "2026-12-20")).toMatch(/suspended for Chesterfield/);
    records[0].status = "active";
    expect(await eligibilityViolation(String(RIDER), ches(), "2026-12-20")).toBe("");
  });

  it("authorization ends before the service day → blocked", async () => {
    records[0].linkedUserId = RIDER;
    records[0].validTo = "2026-12-18";
    expect(await eligibilityViolation(String(RIDER), ches(), "2026-12-20")).toMatch(/expired/);
    expect(await eligibilityViolation(String(RIDER), ches(), "2026-12-18")).toBe("");
  });
});

describe("import", () => {
  const file = (text: string) => ({ buffer: Buffer.from(text, "utf8"), originalname: "referrals.csv" });
  const CSV = [
    "Authorization ID,First Name,Last Name,DOB,Status",
    "DEMO-00001,Jane,Doe,03/04/1950,Active", // unchanged
    "DEMO-00002,Rita,Roe,,Revoked", // update (status + first name)
    "DEMO-00003,Ann,Lee,07/08/1960,", // create
    "DEMO-00003,Ann,Lee,07/08/1960,", // duplicate in file
    ",Bob,,01/01/1970,Active", // error
  ].join("\n");

  it("preview: create / update / unchanged / error, nothing saved", async () => {
    const r = await RiderEligibilityServices.importFile(String(CHESTERFIELD), file(CSV), { commit: false }, undefined);
    expect(r.committed).toBe(false);
    expect(r.summary).toEqual({ total: 5, create: 1, update: 1, unchanged: 1, error: 2 });
    expect(r.rows.map((x) => x.action)).toEqual(["unchanged", "update", "create", "error", "error"]);
    expect(r.rows[3].errors).toEqual(["Same Authorization ID as row 4"]);
    expect(bulkWrite).not.toHaveBeenCalled();
  });

  it("commit: upserts only valid create/update rows, keyed per Funding Source", async () => {
    const r = await RiderEligibilityServices.importFile(String(CHESTERFIELD), file(CSV), { commit: true }, undefined);
    expect(r.committed).toBe(true);
    const ops = bulkWrite.mock.calls[0][0] as any[];
    expect(ops.map((o) => o.updateOne.filter.authorizationKey)).toEqual(["DEMO-00002", "DEMO-00003"]);
    expect(ops.every((o) => String(o.updateOne.filter.countyId) === String(CHESTERFIELD))).toBe(true);
    // Blank DOB cell keeps the stored one; status column sets it.
    expect(ops[0].updateOne.update.$set).toMatchObject({ status: "revoked", firstName: "Rita" });
    expect(ops[0].updateOne.update.$set.dateOfBirth).toBeUndefined();
    // New row without status → active on insert.
    expect(ops[1].updateOne.update.$setOnInsert.status).toBe("active");
  });

  it("missing required columns → no rows processed", async () => {
    const r = await RiderEligibilityServices.importFile(String(CHESTERFIELD), file("Foo,Bar\n1,2"), { commit: true }, undefined);
    expect(r.missingColumns).toEqual(["Authorization ID", "Last Name"]);
    expect(bulkWrite).not.toHaveBeenCalled();
  });

  it("empty file → error", async () => {
    await expect(
      RiderEligibilityServices.importFile(String(CHESTERFIELD), file("Authorization ID,Last Name\n"), { commit: false }, undefined),
    ).rejects.toThrow(/no passenger rows/);
  });
});
