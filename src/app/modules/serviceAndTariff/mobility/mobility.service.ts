import { IMobility } from "./mobility.interface";
import { Mobility } from "./mobility.model";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../../errors/ApiErrors";
import { redisService } from "../../../../redis/redis.service";
import { JwtPayload } from "jsonwebtoken";

/** Strict 24-hex check: Types.ObjectId.isValid() also accepts any 12-char string. */
const assertMobilityId = (id: unknown) => {
  if (typeof id !== "string" || !/^[0-9a-f]{24}$/i.test(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Valid mobility id is required");
  }
};

/**
 * The only fields a client may write. creator / deletedUser are set by the
 * server; validateRequest does not strip unknown keys from req.body.
 */
const pickMobilityFields = (payload: Partial<IMobility>) => {
  const out: Partial<IMobility> = {};
  if (payload?.name !== undefined) out.name = String(payload.name).trim();
  if (payload?.price !== undefined) {
    const price = Number(payload.price);
    if (!Number.isFinite(price) || price < 0) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Price must be a number of 0 or more",
      );
    }
    out.price = price;
  }
  if (payload?.icon !== undefined) out.icon = String(payload.icon);
  if (typeof payload?.status === "boolean") out.status = payload.status;
  return out;
};

const createMobilityIntoDB = async (payload: IMobility, user: JwtPayload) => {
  const result = await Mobility.create({
    ...pickMobilityFields(payload),
    creator: user?.id,
  });
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to create mobility");
  }
  await redisService.del("mobility");
  return result;
};

const getAllMobilityFromDB = async () => {
  const cachedMobility = await redisService.get("mobility");
  if (cachedMobility) {
    return JSON.parse(cachedMobility);
  }
  const result = await Mobility.find({ status: true }).lean();
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to get mobility");
  }
  await redisService.post({
    key: "mobility",
    value: JSON.stringify(result),
    expiration: 24 * 60 * 60, // 24 hours
  });
  return result;
};

const getSingleMobilityFromDB = async (id: string) => {
  assertMobilityId(id);
  const result = await Mobility.findById(id);
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to get mobility");
  }
  return result;
};

const updateMobilityFromDB = async (
  id: string,
  payload: Partial<IMobility>,
) => {
  assertMobilityId(id);
  const result = await Mobility.findByIdAndUpdate(
    id,
    pickMobilityFields(payload),
    { returnDocument: "after", runValidators: true },
  );
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to update mobility");
  }
  await redisService.del("mobility");
  return result;
};

const deleteMobilityFromDB = async (id: string, user: JwtPayload) => {
  assertMobilityId(id);
  const result = await Mobility.findByIdAndUpdate(
    id,
    {
      deletedUser: user?.id,
      status: false,
    },
    { returnDocument: "after" },
  );
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to delete mobility");
  }
  await redisService.del("mobility");
  return result;
};

export const MobilityServices = {
  createMobilityIntoDB,
  getAllMobilityFromDB,
  getSingleMobilityFromDB,
  updateMobilityFromDB,
  deleteMobilityFromDB,
};
