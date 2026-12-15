// QA-02: a passenger's Funding Source is never guessed from the pickup point.

let rider: any = null;
let approved: any[] = [];
jest.mock("../../src/app/modules/user", () => ({
  User: { findById: () => ({ select: () => ({ lean: async () => rider }) }) },
}));
jest.mock("../../src/app/modules/riderEligibility", () => ({
  approvedFundingSources: async () => approved,
}));

import { riderCountyId } from "../../src/app/modules/booking/pricing/pricingCounty";

const U = "64b7f0c2a1b2c3d4e5f60001";
const C1 = "64b7f0c2a1b2c3d4e5f6c001";
const C2 = "64b7f0c2a1b2c3d4e5f6f001";

beforeEach(() => {
  rider = { role: "USER" };
  approved = [];
});

describe("riderCountyId", () => {
  it("no passenger (anonymous quote) → '' (geo lookup allowed)", async () => {
    expect(await riderCountyId(undefined)).toBe("");
    expect(await riderCountyId("nope")).toBe("");
  });

  it("profile Funding Source wins", async () => {
    rider.county = C1;
    approved = [{ countyId: C2, name: "Other" }];
    expect(await riderCountyId(U)).toBe(C1);
  });

  it("no profile Funding Source, approved under one → that one", async () => {
    approved = [{ countyId: C2, name: "Fulton" }];
    expect(await riderCountyId(U)).toBe(C2);
  });

  it("approved under several → must choose", async () => {
    approved = [
      { countyId: C1, name: "Chesterfield" },
      { countyId: C2, name: "Fulton" },
    ];
    await expect(riderCountyId(U)).rejects.toThrow(/more than one Funding Source \(Chesterfield, Fulton\)/);
  });

  it("approved under none → error, never a guessed Funding Source", async () => {
    await expect(riderCountyId(U)).rejects.toThrow(/has no Funding Source/);
  });

  it("staff account (no rider) → ''", async () => {
    rider = { role: "SUPER_ADMIN" };
    expect(await riderCountyId(U)).toBe("");
  });
});
