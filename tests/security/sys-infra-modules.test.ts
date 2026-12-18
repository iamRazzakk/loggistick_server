// System review, group 6: small modules (rule, emergency_contact, facilities).
const redis = { get: jest.fn(), post: jest.fn(), del: jest.fn() };
jest.mock("../../src/redis/redis.service", () => ({ redisService: redis }));

const ruleModel = { findOne: jest.fn(), findOneAndUpdate: jest.fn(), create: jest.fn() };
jest.mock("../../src/app/modules/rule/rule.model", () => ({ Rule: ruleModel }));

const ecModel = { findOne: jest.fn(), findByIdAndUpdate: jest.fn(), create: jest.fn() };
jest.mock("../../src/app/modules/emergency_contact/emergency_contact.model", () => ({
  EmergencyContact: ecModel,
}));

const facModel = { create: jest.fn(), findByIdAndUpdate: jest.fn() };
jest.mock("../../src/app/modules/facilities_and_programs/facilities_and_programs.model", () => ({
  FacilitiesAndPrograms: facModel,
}));

import { RuleService } from "../../src/app/modules/rule/rule.service";
import { EmergencyContactServices } from "../../src/app/modules/emergency_contact/emergency_contact.service";
import { FacilitiesAndProgramsServices } from "../../src/app/modules/facilities_and_programs/facilities_and_programs.service";

const chain = (value: any) => {
  const c: any = { lean: () => c, select: () => c, where: () => c };
  c.then = (res: any, rej: any) => Promise.resolve(value).then(res, rej);
  return c;
};

beforeEach(() => {
  jest.clearAllMocks();
  redis.get.mockResolvedValue(null);
});

describe("rule (public GET /rule/:type)", () => {
  it.each(["evil", "privacy:x", "a".repeat(5000), "__proto__"])(
    "unknown type %j -> 400 and nothing cached (Redis fill by anonymous users)",
    async (type) => {
      await expect(RuleService.getRuleFromDB(type as any)).rejects.toMatchObject({ statusCode: 400 });
      expect(redis.post).not.toHaveBeenCalled();
      expect(ruleModel.findOne).not.toHaveBeenCalled();
    },
  );

  it("known type still works", async () => {
    ruleModel.findOne.mockReturnValue(chain({ type: "terms", content: "c" }));
    await expect(RuleService.getRuleFromDB("terms")).resolves.toMatchObject({ type: "terms" });
  });

  it.each([
    [{ type: "evil", content: "x" }],
    [{ type: "terms", content: { $gt: "" } }],
    [{ type: "terms", content: "" }],
  ])("create rejects %j with 400", async (rule) => {
    await expect(RuleService.createRuleToDB(rule as any)).rejects.toMatchObject({ statusCode: 400 });
    expect(ruleModel.create).not.toHaveBeenCalled();
    expect(ruleModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe("emergency contact (mass assignment)", () => {
  const user = { id: "507f1f77bcf86cd799439011" };
  const evil = {
    name: "Mom",
    relationship: "Parent",
    contactNumber: "+15551234567",
    userId: "507f1f77bcf86cd799439099",
    _id: "507f1f77bcf86cd799439088",
    createdAt: "2000-01-01",
  };

  it("create stores only the 3 fields + the caller's own userId", async () => {
    ecModel.findOne.mockReturnValue(chain(null));
    ecModel.create.mockResolvedValue({ toObject: () => ({}) });
    await EmergencyContactServices.createEmergencyContactIntoDB(user as any, { ...evil } as any);
    expect(ecModel.create.mock.calls[0][0]).toEqual({
      name: "Mom",
      relationship: "Parent",
      contactNumber: "+15551234567",
      userId: user.id,
    });
  });

  it("update sets only the 3 fields, with validators", async () => {
    ecModel.findOne.mockReturnValue(chain({ _id: "e1" }));
    ecModel.findByIdAndUpdate.mockReturnValue(chain({ _id: "e1" }));
    await EmergencyContactServices.createEmergencyContactIntoDB(user as any, { ...evil } as any);
    const [, update, options] = ecModel.findByIdAndUpdate.mock.calls[0];
    expect(update).toEqual({
      $set: { name: "Mom", relationship: "Parent", contactNumber: "+15551234567" },
    });
    expect(options).toMatchObject({ returnDocument: "after", runValidators: true });
  });
});

describe("facilities & programs (mass assignment)", () => {
  it("update can't flip isDeleted or set unknown fields", async () => {
    facModel.findByIdAndUpdate.mockReturnValue(chain({ _id: "f1" }));
    await FacilitiesAndProgramsServices.updateFacilitiesAndProgramsInDB("507f1f77bcf86cd799439011", {
      name: "Clinic",
      isDeleted: true,
      _id: "x",
    } as any);
    const [, update, options] = facModel.findByIdAndUpdate.mock.calls[0];
    expect(update).toEqual({ $set: { name: "Clinic" } });
    expect(options).toMatchObject({ runValidators: true });
  });

  it("create ignores isDeleted from the body", async () => {
    facModel.create.mockResolvedValue({ _id: "f1" });
    await FacilitiesAndProgramsServices.createFacilitiesAndProgramsIntoDB({
      name: "C",
      type: "clinic",
      status: true,
      isDeleted: true,
    } as any);
    expect(facModel.create.mock.calls[0][0]).toEqual({ name: "C", type: "clinic", status: true });
  });
});
