// Signup must reject fake / already-used authorization IDs once a funding
// source has an ID list, and must reserve a valid ID atomically.
const countyFindById = jest.fn();
const authFindOneAndUpdate = jest.fn();

jest.mock("../../src/app/modules/serviceAndTariff/counties/counties.model", () => ({
  County: {
    findById: (...args: unknown[]) => ({
      select: () => ({ lean: () => countyFindById(...args) }),
    }),
  },
}));
jest.mock("../../src/app/modules/funding_sources/funding_authorization.model", () => ({
  FundingAuthorization: {
    findOneAndUpdate: (...args: unknown[]) => ({
      select: () => ({ lean: () => authFindOneAndUpdate(...args) }),
    }),
  },
}));
const sourceExists = jest.fn();
jest.mock("../../src/app/modules/funding_sources/funding_sources.model", () => ({
  FundingSources: { exists: (...args: unknown[]) => sourceExists(...args) },
}));

import { Types } from "mongoose";
import {
  FundingAuthorizationServices,
  INVALID_AUTHORIZATION_MESSAGE,
} from "../../src/app/modules/funding_sources/funding_authorization.service";

const countyId = new Types.ObjectId().toString();
const fundingSourceId = new Types.ObjectId();
const userId = new Types.ObjectId();

const claim = (code: unknown) =>
  FundingAuthorizationServices.claimAuthorization({ countyId, code, userId });

beforeEach(() => {
  jest.clearAllMocks();
  countyFindById.mockResolvedValue({
    fundingSourceId,
    eligibility: { authorizationIdRequired: true },
  });
  sourceExists.mockResolvedValue({ _id: fundingSourceId });
});

describe("claimAuthorization", () => {
  it("rejects a code that is not in the funding source list", async () => {
    authFindOneAndUpdate.mockResolvedValue(null);
    await expect(claim("FAKE-123")).rejects.toThrow(INVALID_AUTHORIZATION_MESSAGE);
  });

  it("rejects malformed input without touching the database", async () => {
    await expect(claim("<script>")).rejects.toThrow(INVALID_AUTHORIZATION_MESSAGE);
    await expect(claim({ $ne: null })).rejects.toThrow(INVALID_AUTHORIZATION_MESSAGE);
    expect(authFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("requires an ID when the county requires one", async () => {
    await expect(claim("  ")).rejects.toThrow("Authorization ID is required");
  });

  it("claims a valid active code for this user only", async () => {
    const authorizationId = new Types.ObjectId();
    authFindOneAndUpdate.mockResolvedValue({ _id: authorizationId });

    const result = await claim(" ab-001 ");

    expect(result).toEqual({ code: "AB-001", authorizationId });
    const [filter, update] = authFindOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ fundingSourceId, code: "AB-001", status: "active" });
    expect(update.$set).toMatchObject({ status: "used", assignedUserId: userId });
  });

  it("rejects any code when the county has no funding source", async () => {
    countyFindById.mockResolvedValue({ fundingSourceId: null, eligibility: {} });
    await expect(claim("ANYTHING-1")).rejects.toThrow(INVALID_AUTHORIZATION_MESSAGE);
    expect(authFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("rejects every code once the funding source is removed", async () => {
    sourceExists.mockResolvedValue(null);
    await expect(claim("AB-001")).rejects.toThrow(INVALID_AUTHORIZATION_MESSAGE);
    expect(authFindOneAndUpdate).not.toHaveBeenCalled();
  });
});
