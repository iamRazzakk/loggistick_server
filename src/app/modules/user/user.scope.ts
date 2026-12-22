/**
 * QA-17 data scope for riders. A rider belongs to a Funding Source through
 * their profile (`User.county`) or through an approved passenger record linked
 * to them (`RiderEligibility.linkedUserId`). Staff limited to some Funding
 * Sources see a rider when either points inside their scope. A rider with no
 * Funding Source at all is private pay.
 */
import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { JwtPayload } from "jsonwebtoken";
import { DataScope, fundingSourceFilter, getDataScope } from "../../../helpers/dataScope";
import { RiderEligibility } from "../riderEligibility";
import { County } from "../serviceAndTariff";
import { User } from "./user.model";
import { USER_ROLES } from "../../../enums/user";

/** Mongo filter on User for the riders in scope ({} = no restriction). */
export const riderScopeFilter = async (
  scope: DataScope | null,
): Promise<Record<string, unknown>> => {
  if (!scope) return {};
  const linked = scope.countyIds.length
    ? await RiderEligibility.distinct("linkedUserId", {
        countyId: { $in: scope.countyIds },
        linkedUserId: { $ne: null },
      })
    : [];
  return {
    $or: [
      fundingSourceFilter(scope, "county"),
      ...(linked.length ? [{ _id: { $in: linked as Types.ObjectId[] } }] : []),
    ],
  };
};

/** Detail routes: a rider outside the scope answers 404, like a missing one. */
export const assertRiderInScope = async (
  scope: DataScope | null,
  riderId: string,
  notFoundMessage = "User doesn't exist!",
): Promise<void> => {
  if (!scope) return;
  if (!Types.ObjectId.isValid(riderId)) {
    throw new ApiError(StatusCodes.NOT_FOUND, notFoundMessage);
  }
  // Drivers and staff are shared; only riders are limited.
  const found = await User.exists({
    $and: [
      { _id: new Types.ObjectId(riderId) },
      { $or: [{ role: { $ne: USER_ROLES.USER } }, await riderScopeFilter(scope)] },
    ],
  });
  if (!found) throw new ApiError(StatusCodes.NOT_FOUND, notFoundMessage);
};

/**
 * QA-17: the staff users a scoped user may see and manage: those whose data
 * scope is inside theirs (and themselves). Super Admin and unscoped staff see
 * everyone. A user on "all data" is outside every restricted scope.
 */
export const staffVisibilityFilter = async (
  actor?: JwtPayload,
): Promise<Record<string, unknown>> => {
  const own = await getDataScope(actor);
  if (!own) return {};
  const ownCounties = own.countyIds.map(String);
  // An organization is inside the scope when every Funding Source it pays for is.
  const counties = await County.find({ payersId: { $ne: null } })
    .select("payersId")
    .lean<{ _id: unknown; payersId?: unknown }[]>();
  const outsidePayers = new Set(
    counties.filter((c) => !ownCounties.includes(String(c._id))).map((c) => String(c.payersId)),
  );
  const payerIds = [...new Set(counties.map((c) => String(c.payersId)))]
    .filter((p) => !outsidePayers.has(p))
    .map((p) => new Types.ObjectId(p));
  return {
    $or: [
      { _id: new Types.ObjectId(String(actor!.id)) },
      {
        "dataScope.all": false,
        "dataScope.countyIds": { $not: { $elemMatch: { $nin: own.countyIds } } },
        "dataScope.payerIds": { $not: { $elemMatch: { $nin: payerIds } } },
        ...(own.includePrivatePay ? {} : { "dataScope.includePrivatePay": { $ne: true } }),
      },
    ],
  };
};
