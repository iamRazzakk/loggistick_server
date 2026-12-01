// Signup must reject fake / already-used authorization IDs once a funding
// source has an ID list, and must reserve a valid ID atomically.
const countyFindById = jest.fn();
const authExists = jest.fn();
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
    exists: (...args: unknown[]) => authExists(...args),
    findOneAndUpdate: (...args: unknown[]) => ({
      select: () => ({ lean: () => authFindOneAndUpdate(...args) }),
    }),
  },
}));
jest.mock("../../src/app/modules/funding_sources/funding_sources.model", () => ({
  FundingSources: {},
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
  authExists.mockResolvedValue({ _id: new Types.ObjectId() });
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

  it("keeps the old behavior while the source has no ID list", async () => {
    authExists.mockResolvedValue(null);
    const result = await claim("anything-1");
    expect(result).toEqual({ code: "ANYTHING-1", authorizationId: null });
    expect(authFindOneAndUpdate).not.toHaveBeenCalled();
  });
});
