import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { errorLogger } from "../../../shared/logger";
import { redisService } from "../../../redis/redis.service";
import { IFundingSources } from "./funding_sources.interface";
import { FundingSources } from "./funding_sources.model";
import { deactivateCountiesOfFundingSource } from "../serviceAndTariff";

const FUNDING_SOURCES_CACHE_KEY = "fundingSources";

/** Strict 24-hex check: Types.ObjectId.isValid() also accepts any 12-char string. */
const assertFundingSourceId = (id: unknown) => {
  if (typeof id !== "string" || !/^[0-9a-f]{24}$/i.test(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid funding source id");
  }
};

/**
 * Client-writable fields. `isDeleted` is server-only: setting it back to
 * false would revive a removed source without re-activating its counties.
 */
const WRITABLE_FIELDS = [
  "name",
  "type",
  "programName",
  "description",
  "effectiveFrom",
  "effectiveUntil",
  "defaultCountyId",
  "isFullyCovered",
  "status",
] as const;

const pickFundingSourceFields = (payload: Partial<IFundingSources>) => {
  const out: Record<string, unknown> = {};
  for (const key of WRITABLE_FIELDS) {
    const value = (payload as Record<string, unknown> | undefined)?.[key];
    if (value !== undefined) out[key] = value;
  }
  return out as Partial<IFundingSources>;
};

const createFundingSourcesIntoDB = async (
  payload: IFundingSources,
): Promise<IFundingSources> => {
  const result = await FundingSources.create(pickFundingSourceFields(payload));
  await redisService.del(FUNDING_SOURCES_CACHE_KEY);
  if (!result) {
    throw new ApiError(400, "Failed to create funding sources");
  }
  return result;
};

const getAllFundingSourcesFromDB = async (): Promise<IFundingSources[]> => {
  //
  const cachedData = await redisService.get(FUNDING_SOURCES_CACHE_KEY);
  if (cachedData) {
    return JSON.parse(cachedData);
  }
  const result = await FundingSources.find({ isDeleted: false }).select("-__v").lean();
  await redisService.post({
    key: FUNDING_SOURCES_CACHE_KEY,
    value: JSON.stringify(result),
    expiration: 24 * 60 * 60, // 24 hours
  });
  return result;
};

const getSingleFundingSourcesFromDB = async (
  id: string,
): Promise<IFundingSources> => {
  assertFundingSourceId(id);
  const result = await FundingSources.findById(id)
    .select("-__v")
    .where({ isDeleted: false })
    .lean();
  if (!result) {
    throw new ApiError(404, "Funding sources not found");
  }
  return result;
};

const updateFundingSourcesInDB = async (
  id: string,
  payload: IFundingSources,
): Promise<IFundingSources> => {
  assertFundingSourceId(id);
  const result = await FundingSources.findByIdAndUpdate(
    id,
    pickFundingSourceFields(payload),
    { returnDocument: "after", runValidators: true },
  )
    .where({ isDeleted: false })
    .lean();
  if (!result) {
    throw new ApiError(404, "Funding sources not found");
  }
  await redisService.del(FUNDING_SOURCES_CACHE_KEY);
  return result;
};

/**
 * Removes a funding source: soft-deletes it, turns off its county contracts
 * and clears every Redis cache that could still serve it (funding source
 * list, county lists and single-county responses).
 *
 * Idempotent: calling it again for an already-removed source re-runs the
 * county and cache cleanup, so a failed cache clear can simply be retried.
 */
const deleteFundingSourcesFromDB = async (
  id: string,
): Promise<IFundingSources> => {
  assertFundingSourceId(id);
  const removedSource = await FundingSources.findByIdAndUpdate(
    id,
    { $set: { isDeleted: true, status: false } },
    { returnDocument: "after" },
  ).lean();
  if (!removedSource) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Funding sources not found");
  }

  try {
    await deactivateCountiesOfFundingSource(
      removedSource._id as Types.ObjectId,
      removedSource.defaultCountyId ?? null,
    );
    await redisService.del(FUNDING_SOURCES_CACHE_KEY);
  } catch (error) {
    errorLogger.error(`Cleanup after removing funding source ${id} failed`, error);
    throw new ApiError(
      StatusCodes.INTERNAL_SERVER_ERROR,
      "Funding source was removed, but its cache could not be cleared. Please try deleting again.",
    );
  }
  return removedSource;
};

export const FundingSourcesServices = {
  createFundingSourcesIntoDB,
  getAllFundingSourcesFromDB,
  getSingleFundingSourcesFromDB,
  updateFundingSourcesInDB,
  deleteFundingSourcesFromDB,
};
