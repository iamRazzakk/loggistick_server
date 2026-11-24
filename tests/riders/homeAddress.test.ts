import { UserManagementValidations } from "../../src/app/modules/user-management/user-management.validation";

const base = {
  firstName: "Jane",
  lastName: "Doe",
  email: "jane@example.com",
  contact: "+18045551234",
};

const parse = (body: Record<string, unknown>) =>
  UserManagementValidations.createRiderZodSchema.safeParse({ body });

describe("create rider homeAddress", () => {
  it("accepts an address with [lng, lat] coordinates", () => {
    const r = parse({
      ...base,
      homeAddress: { address: "  10 Main St, Chesterfield, VA ", coordinates: [-77.59, 37.42] },
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.body.homeAddress).toEqual({
        address: "10 Main St, Chesterfield, VA",
        coordinates: [-77.59, 37.42],
      });
    }
  });

  it("is optional for API callers", () => {
    expect(parse(base).success).toBe(true);
  });

  it("rejects an empty address", () => {
    expect(parse({ ...base, homeAddress: { address: "  " } }).success).toBe(false);
  });

  it("rejects out-of-range coordinates (e.g. lat/lng swapped past 90)", () => {
    expect(
      parse({ ...base, homeAddress: { address: "X", coordinates: [37.42, -177.59] } }).success,
    ).toBe(false);
  });
});
