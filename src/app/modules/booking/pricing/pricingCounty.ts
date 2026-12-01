import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../../errors/ApiErrors";
import { County, countyPointGeoFilter, ICounty } from "../../serviceAndTariff";
import { User } from "../../user";
import { isCountyEffective } from "./tripPricing";
import { LngLat } from "./tripDistance";

export type PricingCounty = { _id: Types.ObjectId } & ICounty;

const serviceDayOf = (serviceDate?: string) => {
  if (serviceDate && /^\d{4}-\d{2}-\d{2}$/.test(serviceDate))
    return serviceDate;
  return new Date().toISOString().slice(0, 10);
};

const effectiveFilter = (serviceDay: string) => ({
  $and: [
    {
      $or: [
        { effectiveFrom: { $exists: false } },
        { effectiveFrom: null },
        { effectiveFrom: "" },
        { effectiveFrom: { $lte: serviceDay } },
      ],
    },
    {
      $or: [
        { effectiveTo: { $exists: false } },
        { effectiveTo: null },
        { effectiveTo: "" },
        { effectiveTo: { $gte: serviceDay } },
      ],
    },
  ],
});

const findCountyForPoint = (point: LngLat, serviceDay: string) => {
  const filter: Record<string, unknown> = {
    isActive: true,
    ...effectiveFilter(serviceDay),
    ...countyPointGeoFilter(point),
  };
  return County.findOne(filter)
    .sort({ effectiveFrom: -1 })
    .lean<PricingCounty>();
};

const loadActiveCounty = (countyId: string) =>
  County.findOne({
    _id: new Types.ObjectId(countyId),
    isActive: true,
  }).lean<PricingCounty>();

/**
 * countyId, when sent, selects the tariff.
 * Otherwise the rider id is used to read User.county.
 * Geo lookup stays only when neither id resolves a county.
 */
export const resolvePickupCounty = async (input: {
  pickup: LngLat;
  countyId?: string;
  userId?: string;
  serviceDate?: string;
}) => {
  const serviceDay = serviceDayOf(input.serviceDate);
  let countyId = input.countyId;
  if (
    (!countyId || !Types.ObjectId.isValid(countyId)) &&
    input.userId &&
    Types.ObjectId.isValid(input.userId)
  ) {
    const rider = await User.findById(input.userId).select("county").lean();
    if (rider?.county) countyId = String(rider.county);
  }

  if (countyId && Types.ObjectId.isValid(countyId)) {
    const county = await loadActiveCounty(countyId);
    if (!county) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Active county not found for this rider.",
      );
    }
    if (!isCountyEffective(county, serviceDay)) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Pricing county is not effective on this service date.",
      );
    }
    return county;
  }

  return findCountyForPoint(input.pickup, serviceDay);
};

export const countyCoversPoint = (countyId: Types.ObjectId, point: LngLat) =>
  County.exists({
    _id: countyId,
    isActive: true,
    ...countyPointGeoFilter(point),
  });
