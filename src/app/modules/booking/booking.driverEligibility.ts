import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { User } from "../user";

/**
 * Who may be given a trip: an approved, admin-verified, not banned DRIVER.
 * The same filter is used for one-by-one and bulk assignment, so a pending,
 * rejected or "more information needed" applicant never gets a trip.
 */
export const ASSIGNABLE_DRIVER_FILTER = {
  role: USER_ROLES.DRIVER,
  applicationStatus: "approved",
  isAdminVerifiedDriver: true,
  isBanned: { $ne: true },
} as const;

/** 400 unless `driverId` is an assignable driver (see above). */
export const assertAssignableDriver = async (driverId: unknown) => {
  const id = String(driverId ?? "");
  if (!/^[0-9a-f]{24}$/i.test(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid driver id");
  }
  const driver = await User.findOne({ _id: id, ...ASSIGNABLE_DRIVER_FILTER })
    .select("_id")
    .lean();
  if (!driver) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "This driver can't take trips: the account is not an approved, active driver.",
    );
  }
};
