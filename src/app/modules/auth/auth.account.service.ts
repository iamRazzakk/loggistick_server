/** Account actions: self-delete and user details. */
import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { User } from "../user";
import { Booking } from "../booking";

// delete user
export const deleteUserFromDB = async (user: JwtPayload, password: string) => {
  const isExistUser = await User.findById(user.id).select("+password");
  if (!isExistUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }

  //check match password
  if (
    password &&
    !(await User.isMatchPassword(password, isExistUser.password))
  ) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Password is incorrect");
  }

  const updateUser = await User.findByIdAndDelete(user.id);
  if (!updateUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }
  return;
};

// single user details
export const getSingleUserDetailsFromDB = async (id: string) => {
  if (!Types.ObjectId.isValid(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }

  const userId = new Types.ObjectId(id);

  const [user, bookingTotals] = await Promise.all([
    User.findById(userId).lean(),
    Booking.aggregate<{
      totalRiderAmount: number;
      totalOrganizationAmount: number;
    }>([
      { $match: { userId } },
      {
        $group: {
          _id: null,
          totalRiderAmount: {
            $sum: { $ifNull: ["$passengerCoPay", { $ifNull: ["$price", 0] }] },
          },
          totalOrganizationAmount: {
            $sum: { $ifNull: ["$organizationContribution", 0] },
          },
        },
      },
    ]),
  ]);

  if (!user) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }

  const totalRiderAmount = bookingTotals[0]?.totalRiderAmount ?? 0;
  const totalOrganizationAmount = bookingTotals[0]?.totalOrganizationAmount ?? 0;

  return {
    ...user,
    totalRiderAmount,
    totalOrganizationAmount,
    totalAmount: totalRiderAmount + totalOrganizationAmount,
  };
};
