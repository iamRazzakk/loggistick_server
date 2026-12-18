/** Account actions: self-delete and user details. */
import {
  fundingSourceFilter,
  getDataScope,
  isFundingSourceInScope,
} from "../../../helpers/dataScope";
import { assertRiderInScope } from "../user";
import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { User, USER_HIDDEN_FIELDS, isObjectIdString } from "../user";
import { Booking } from "../booking";
import { eligibilityForUser } from "../riderEligibility";

// delete user
export const deleteUserFromDB = async (user: JwtPayload, password: string) => {
  const isExistUser = await User.findById(user.id).select("+password");
  if (!isExistUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }

  // Password is required whenever the account has one (it used to be skipped
  // when the body had no password at all).
  if (isExistUser.password) {
    if (typeof password !== "string" || !password) {
      throw new ApiError(StatusCodes.BAD_REQUEST, "Password is required");
    }
    if (!(await User.isMatchPassword(password, isExistUser.password))) {
      throw new ApiError(StatusCodes.BAD_REQUEST, "Password is incorrect");
    }
  }

  const updateUser = await User.findByIdAndDelete(user.id);
  if (!updateUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }
  return;
};

// single user details
// Trips and spend count only finished trips (QA-01/02 Rev4: the profile showed
// 0 trips next to a spend that summed every booking, cancelled ones included,
// and the full trip price when a co-pay was missing).
const FINISHED_TRIP_STATUSES = ["completed", "trip-completed"];

export const getSingleUserDetailsFromDB = async (id: string, actor?: JwtPayload) => {
  // Strict 24-hex: Types.ObjectId.isValid also accepts any 12-char string.
  if (!isObjectIdString(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }
  // QA-17: a rider outside the user's Funding Sources is not found; totals and
  // program eligibility show only the user's Funding Sources.
  const scope = await getDataScope(actor);
  await assertRiderInScope(scope, id);

  const userId = new Types.ObjectId(id);

  const user = await User.findById(userId)
    // Dispatchers can read this: no tokens / Stripe ids / FCM token.
    .select(USER_HIDDEN_FIELDS)
    // Funding Source name instead of its database id.
    .populate({
      path: "county",
      select: "name programName payersId",
      populate: { path: "payersId", select: "name" },
    })
    .lean();

  if (!user) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }

  const by = user.role === "DRIVER" ? "driverId" : "userId";
  const [totals, eligibility] = await Promise.all([
    Booking.aggregate<{
      trips: number;
      totalRiderAmount: number;
      totalOrganizationAmount: number;
      paidRiderAmount: number;
    }>([
      { $match: { [by]: userId, ...fundingSourceFilter(scope) } },
      {
        $group: {
          _id: null,
          trips: {
            $sum: { $cond: [{ $in: ["$bookingStatus", FINISHED_TRIP_STATUSES] }, 1, 0] },
          },
          totalRiderAmount: {
            $sum: {
              $cond: [
                { $in: ["$bookingStatus", FINISHED_TRIP_STATUSES] },
                { $ifNull: ["$passengerCoPay", 0] },
                0,
              ],
            },
          },
          totalOrganizationAmount: {
            $sum: {
              $cond: [
                { $in: ["$bookingStatus", FINISHED_TRIP_STATUSES] },
                { $ifNull: ["$organizationContribution", 0] },
                0,
              ],
            },
          },
          // Co-pay actually collected (any status), for reconciling with payments.
          paidRiderAmount: {
            $sum: {
              $cond: [{ $eq: ["$paymentStatus", "paid"] }, { $ifNull: ["$passengerCoPay", 0] }, 0],
            },
          },
        },
      },
    ]),
    user.role === "USER"
      ? eligibilityForUser(id).then((recs) =>
          recs.filter((r) => isFundingSourceInScope(scope, r.countyId)),
        )
      : Promise.resolve([]),
  ]);

  const t = totals[0];
  const totalRiderAmount = t?.totalRiderAmount ?? 0;
  const totalOrganizationAmount = t?.totalOrganizationAmount ?? 0;

  return {
    ...user,
    trip: t?.trips ?? 0,
    totalRiderAmount,
    totalOrganizationAmount,
    totalAmount: totalRiderAmount + totalOrganizationAmount,
    paidRiderAmount: t?.paidRiderAmount ?? 0,
    eligibility,
  };
};
