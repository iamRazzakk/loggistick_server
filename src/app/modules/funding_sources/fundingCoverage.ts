import { Types } from "mongoose";
import { County } from "../serviceAndTariff/counties/counties.model";
import { User } from "../user/user.model";
import { FundingSources } from "./funding_sources.model";

/** True when the county's funding source is marked 100% free. */
export const isCountyFullyCovered = async (countyId: unknown) => {
  if (!countyId || !Types.ObjectId.isValid(String(countyId))) return false;
  const county = await County.findById(countyId)
    .select("fundingSourceId")
    .lean<{ fundingSourceId?: Types.ObjectId | null } | null>();
  if (!county?.fundingSourceId) return false;
  const source = await FundingSources.findOne({
    _id: county.fundingSourceId,
    isDeleted: false,
    status: true,
  })
    .select("isFullyCovered")
    .lean();
  return Boolean(source?.isFullyCovered);
};

/**
 * Rider pays no passenger co-pay (no Stripe checkout, no saved card) when
 * the admin marked the rider exempt, or the rider's funding source is 100%
 * free. The rider's own county wins; `fallbackCountyId` (the booking's county)
 * is used only for riders without one.
 */
export const isRiderFullyCovered = async (
  userId?: unknown,
  fallbackCountyId?: unknown,
) => {
  if (!userId || !Types.ObjectId.isValid(String(userId))) return false;
  const rider = await User.findById(userId)
    .select("isCoPayExempt county")
    .lean();
  if (!rider) return false;
  if (rider.isCoPayExempt) return true;
  return isCountyFullyCovered(rider.county ?? fallbackCountyId);
};
