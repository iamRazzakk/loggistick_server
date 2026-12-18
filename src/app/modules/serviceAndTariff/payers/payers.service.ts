import { StatusCodes } from "http-status-codes";
import ApiError from "../../../../errors/ApiErrors";
import { redisService } from "../../../../redis/redis.service";
import { IPayers } from "./payers.interface";
import { Payers } from "./payers.model";
import {
  PAYERS_ADMIN_CACHE_KEY,
  PAYERS_CACHE_KEY,
} from "./payers.constants";

/** Strict 24-hex check: Types.ObjectId.isValid() also accepts any 12-char string. */
const assertPayerId = (id: unknown) => {
  if (typeof id !== "string" || !/^[0-9a-f]{24}$/i.test(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Valid payer id is required");
  }
};

/** Writable fields only; validateRequest does not strip unknown body keys. */
const pickPayerFields = (payload: Partial<IPayers>) => {
  const out: Partial<IPayers> = {};
  if (payload?.name !== undefined) out.name = payload.name;
  if (payload?.type !== undefined) out.type = payload.type;
  if (payload?.isActive !== undefined) out.isActive = payload.isActive;
  return out;
};

const invalidatePayersCache = async () => {
  await redisService.del(PAYERS_CACHE_KEY);
  await redisService.del(PAYERS_ADMIN_CACHE_KEY);
};

const createPayersIntoDB = async (payload: IPayers) => {
  const result = await Payers.create(pickPayerFields(payload));
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to create payer");
  }
  await invalidatePayersCache();
  return result;
};

const getAllPayersFromDB = async () => {
  const cachedPayers = await redisService.get(PAYERS_CACHE_KEY);
  if (cachedPayers) {
    return JSON.parse(cachedPayers);
  }

  const result = await Payers.find({ isActive: true }).sort({ createdAt: 1 }).lean();
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to get payers");
  }

  await redisService.post({
    key: PAYERS_CACHE_KEY,
    value: JSON.stringify(result),
    expiration: 24 * 60 * 60, // 24 hours
  });

  return result;
};

const getAllPayersForAdminFromDB = async () => {
  const cachedPayers = await redisService.get(PAYERS_ADMIN_CACHE_KEY);
  if (cachedPayers) {
    return JSON.parse(cachedPayers);
  }

  const result = await Payers.find().lean();
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to get payers");
  }

  await redisService.post({
    key: PAYERS_ADMIN_CACHE_KEY,
    value: JSON.stringify(result),
    expiration: 24 * 60 * 60,
  });

  return result;
};

const getSinglePayersFromDB = async (id: string) => {
  assertPayerId(id);
  const result = await Payers.findById(id).lean();
  if (!result) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Payer not found");
  }
  return result;
};

const updatePayersFromDB = async (id: string, payload: Partial<IPayers>) => {
  assertPayerId(id);
  const result = await Payers.findByIdAndUpdate(id, pickPayerFields(payload), {
    returnDocument: "after",
    runValidators: true,
  });
  if (!result) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Payer not found");
  }
  await invalidatePayersCache();
  return result;
};

const deletePayersFromDB = async (id: string) => {
  assertPayerId(id);
  const result = await Payers.findByIdAndUpdate(
    id,
    { isActive: false },
    { returnDocument: "after" },
  );
  if (!result) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Payer not found");
  }
  await invalidatePayersCache();
  return result;
};

export const PayersServices = {
  createPayersIntoDB,
  getAllPayersFromDB,
  getAllPayersForAdminFromDB,
  getSinglePayersFromDB,
  updatePayersFromDB,
  deletePayersFromDB,
};
