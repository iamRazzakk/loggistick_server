import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../../errors/ApiErrors";
import { County, countyPointGeoFilter, ICounty } from "../../serviceAndTariff";
import { businessToday } from "../../../../util/businessTime";
import { User } from "../../user";
import { isCountyEffective } from "./tripPricing";
import { LngLat } from "./tripDistance";
import { approvedFundingSources } from "../../riderEligibility";

export type PricingCounty = { _id: Types.ObjectId } & ICounty;

const serviceDayOf = (serviceDate?: string) => {
  if (serviceDate && /^\d{4}-\d{2}-\d{2}$/.test(serviceDate))
    return serviceDate;
  return businessToday();
};

export const effectiveFilter = (serviceDay: string) => ({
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
 * The passenger's own Funding Source (QA-02): User.county, else the only
 * Funding Source they are approved under. A passenger approved under several
 * must have one chosen; a passenger with none is never given one by pickup
 * location (that is how an unrelated Funding Source got billed).
 * Returns "" when there is no passenger (anonymous quote).
 */
export const riderCountyId = async (userId?: string): Promise<string> => {
  if (!userId || !Types.ObjectId.isValid(userId)) return "";
  const rider = await User.findById(userId).select("county role").lean();
  if (!rider) return "";
  if (rider.county) return String(rider.county);
  if (rider.role && rider.role !== "USER") return "";
  const approved = await approvedFundingSources(userId);
  if (approved.length === 1) return approved[0].countyId;
  if (approved.length > 1)
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `This passenger is approved under more than one Funding Source (${approved.map((a) => a.name).join(", ")}). Choose the Funding Source for this trip.`,
    );
  throw new ApiError(
    StatusCodes.BAD_REQUEST,
    "This passenger has no Funding Source. Set the passenger's Funding Source before booking.",
  );
};

/**
 * countyId, when sent, selects the tariff.
 * Otherwise the passenger's own Funding Source (see riderCountyId).
 * Geo lookup stays only for a quote with no passenger at all.
 */
export const resolvePickupCounty = async (input: {
  pickup: LngLat;
  countyId?: string;
  userId?: string;
  serviceDate?: string;
}) => {
  const serviceDay = serviceDayOf(input.serviceDate);
  let countyId = input.countyId;
  if (!countyId || !Types.ObjectId.isValid(countyId)) {
    countyId = await riderCountyId(input.userId);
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
