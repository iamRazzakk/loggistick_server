// QA-01 / QA-02 Rev4: the dashboard Edit Rider screen saved nothing, and the
// Riders search missed full names and Authorization IDs.

let stored: any;
let eligibility: any[] = [];
const verifyForSignup = jest.fn();
const claimForUser = jest.fn(async (..._a: any[]) => true);
const systemLog = jest.fn(async (..._a: any[]) => null);

const leanQuery = (value: () => any) => {
  const q: any = {};
  q.select = () => q;
  q.lean = async () => value();
  q.then = (res: any, rej: any) => Promise.resolve(value()).then(res, rej);
  return q;
};

jest.mock("../../src/app/modules/user/user.model", () => ({
  User: {
    findOne: jest.fn(async (f: any) => (stored && String(f._id) === String(stored._id) && f.role === stored.role ? stored : null)),
    findById: () => leanQuery(() => stored),
    findOneAndUpdate: jest.fn((_f: any, u: any) => {
      Object.assign(stored, u.$set ?? {});
      for (const k of Object.keys(u.$unset ?? {})) delete stored[k];
      return leanQuery(() => ({ ...stored }));
    }),
  },
}));
jest.mock("../../src/app/modules/riderEligibility", () => ({
  verifyForSignup: (...a: any[]) => verifyForSignup(...a),
  claimForUser: (...a: any[]) => claimForUser(...a),
  RiderEligibility: {
    find: (f: any) => ({
      select: async () =>
        eligibility.filter(
          (r) =>
            String(r.countyId) === String(f.countyId) &&
            String(r.linkedUserId) === String(f.linkedUserId) &&
            (!f._id || String(r._id) !== String(f._id.$ne)),
        ),
    }),
    updateOne: jest.fn(async (f: any, u: any) => {
      const r = eligibility.find((x) => String(x._id) === String(f._id));
      if (r) Object.assign(r, u.$set);
      return { modifiedCount: r ? 1 : 0 };
    }),
  },
}));
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  County: { exists: jest.fn(async () => ({ _id: 1 })) },
}));
jest.mock("../../src/app/modules/systemLog", () => ({
  SystemLogServices: { createSystemLogIntoDB: (...a: any[]) => systemLog(...a) },
  collectSystemLogChanges: (b: any, a: any, fields: string[]) =>
    fields.filter((f) => String(b[f]) !== String(a[f])).map((f) => ({ field: f, before: b[f], after: a[f] })),
}));
jest.mock("../../src/queue/email.queue", () => ({ emailQueue: { add: jest.fn() } }));
jest.mock("../../src/app/modules/booking", () => ({ Booking: { aggregate: async () => [] } }));

import { Types } from "mongoose";
import { UserManagementServices } from "../../src/app/modules/user-management/user-management.service";
import { riderSearchFilter } from "../../src/app/modules/user/user.directory.service";

const RIDER = new Types.ObjectId("64b7f0c2a1b2c3d4e5f60001");
const CHESTERFIELD = new Types.ObjectId("64b7f0c2a1b2c3d4e5f6c001");
const STAFF = { id: "64b7f0c2a1b2c3d4e5f6a001", role: "DISPATCHER", email: "d@x.io" };
const OLD_REC = new Types.ObjectId();
const NEW_REC = new Types.ObjectId();

beforeEach(() => {
  jest.clearAllMocks();
  stored = {
    _id: RIDER,
    role: "USER",
    firstName: "Kabir",
    lastName: "Tester",
    contact: "+18045550101",
    dateOfBirth: new Date("1987-11-12T00:00:00.000Z"),
    county: CHESTERFIELD,
    authorizationID: "1212",
  };
  eligibility = [{ _id: OLD_REC, countyId: CHESTERFIELD, linkedUserId: RIDER }];
  verifyForSignup.mockResolvedValue(null);
});

describe("staff edits a rider", () => {
  it("saves name and phone without an approved-list check", async () => {
    await UserManagementServices.updateRider(String(RIDER), { firstName: "Kabir A", contact: "+18045550199" }, STAFF);
    expect(stored.firstName).toBe("Kabir A");
    expect(stored.contact).toBe("+18045550199");
    expect(verifyForSignup).not.toHaveBeenCalled();
    expect((systemLog.mock.calls[0] as any)[0].changes.map((c: any) => c.field)).toEqual(["firstName", "contact"]);
  });

  it("new Authorization ID: checks the list as staff, links the record, unlinks the old one", async () => {
    verifyForSignup.mockResolvedValue({ _id: NEW_REC, countyId: CHESTERFIELD, authorizationId: "1211" });
    await UserManagementServices.updateRider(
      String(RIDER),
      { authorizationID: "1211", dateOfBirth: "1986-12-30" },
      STAFF,
    );
    expect(verifyForSignup).toHaveBeenCalledWith(
      expect.objectContaining({
        countyId: String(CHESTERFIELD),
        authorizationId: "1211",
        lastName: "Tester",
        forUserId: RIDER,
        byStaff: true,
      }),
    );
    expect(claimForUser).toHaveBeenCalledWith(NEW_REC, RIDER);
    expect(stored.authorizationID).toBe("1211");
    expect(eligibility[0].linkedUserId).toBeNull();
  });

  it("a rejected check saves nothing", async () => {
    verifyForSignup.mockRejectedValue(new Error("Your name or date of birth does not match"));
    await expect(
      UserManagementServices.updateRider(String(RIDER), { authorizationID: "1211" }, STAFF),
    ).rejects.toThrow(/does not match/);
    expect(stored.authorizationID).toBe("1212");
    expect(eligibility[0].linkedUserId).toEqual(RIDER);
  });

  it("clearing the Funding Source (private pay) skips the list check", async () => {
    await UserManagementServices.updateRider(String(RIDER), { county: "" }, STAFF);
    expect(stored.county).toBeUndefined();
    expect(verifyForSignup).not.toHaveBeenCalled();
  });

  it("only riders can be edited here", async () => {
    stored.role = "DRIVER";
    await expect(UserManagementServices.updateRider(String(RIDER), { firstName: "X" }, STAFF)).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

describe("Riders search", () => {
  it("full name: every word must match some field", () => {
    const f: any = riderSearchFilter("Kabir Tester");
    expect(f.$and).toHaveLength(2);
    expect(f.$and[0].$or).toEqual(expect.arrayContaining([{ firstName: { $regex: "Kabir", $options: "i" } }]));
  });

  it("Authorization ID is searchable", () => {
    const f: any = riderSearchFilter("1211");
    expect(f.$and[0].$or).toEqual(expect.arrayContaining([{ authorizationID: { $regex: "1211", $options: "i" } }]));
  });

  it("formatted phone matches on digits; regex characters are escaped", () => {
    const f: any = riderSearchFilter("(804)");
    expect(f.$and[0].$or).toEqual(expect.arrayContaining([{ contact: { $regex: "804" } }]));
    expect(f.$and[0].$or[0].firstName.$regex).toBe("\\(804\\)");
  });

  it("empty search → no filter", () => {
    expect(riderSearchFilter("   ")).toBeNull();
  });
});
