// Removing a funding source must turn off its county contracts and clear
// every cached copy, so it cannot keep showing up from Redis.
const findByIdAndUpdate = jest.fn();
const deactivateCounties = jest.fn();
const redisDel = jest.fn();

jest.mock("../../src/app/modules/funding_sources/funding_sources.model", () => ({
  FundingSources: {
    findByIdAndUpdate: (...args: unknown[]) => ({ lean: () => findByIdAndUpdate(...args) }),
  },
}));
jest.mock("../../src/app/modules/serviceAndTariff", () => ({
  deactivateCountiesOfFundingSource: (...args: unknown[]) => deactivateCounties(...args),
}));
jest.mock("../../src/redis/redis.service", () => ({
  redisService: { del: (...args: unknown[]) => redisDel(...args) },
}));
jest.mock("../../src/shared/logger", () => ({ errorLogger: { error: jest.fn() } }));

import { Types } from "mongoose";
import { FundingSourcesServices } from "../../src/app/modules/funding_sources/funding_sources.service";

const sourceId = new Types.ObjectId();
const defaultCountyId = new Types.ObjectId();

beforeEach(() => {
  jest.clearAllMocks();
  findByIdAndUpdate.mockResolvedValue({ _id: sourceId, defaultCountyId, isDeleted: true });
  deactivateCounties.mockResolvedValue(1);
  redisDel.mockResolvedValue(undefined);
});

describe("deleteFundingSourcesFromDB", () => {
  it("soft-deletes, turns off its counties and clears the cache", async () => {
    await FundingSourcesServices.deleteFundingSourcesFromDB(String(sourceId));

    expect(findByIdAndUpdate.mock.calls[0][1]).toEqual({
      $set: { isDeleted: true, status: false },
    });
    expect(deactivateCounties).toHaveBeenCalledWith(sourceId, defaultCountyId);
    expect(redisDel).toHaveBeenCalledWith("fundingSources");
  });

  it("reports a failed cache clear so the admin can retry", async () => {
    redisDel.mockRejectedValue(new Error("redis down"));
    await expect(
      FundingSourcesServices.deleteFundingSourcesFromDB(String(sourceId)),
    ).rejects.toThrow("cache could not be cleared");
  });

  it("rejects an invalid id without touching the database", async () => {
    await expect(
      FundingSourcesServices.deleteFundingSourcesFromDB("not-an-id"),
    ).rejects.toThrow("Invalid funding source id");
    expect(findByIdAndUpdate).not.toHaveBeenCalled();
  });
});
