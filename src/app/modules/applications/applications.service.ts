import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { User } from "../user/user.model";
import QueryBuilder from "../../builder/queryBuilder";
import { USER_ROLES } from "../../../enums/user";
import { VehicleAssign } from "../vehicleassign/vehicleassign.model";

const updateDriverApplicationsStatusToDB = async (
  id: string,
  payload: {
    applicationStatus: "approved" | "rejected";
    isAdminVerifiedDriver: boolean;
  },
) => {
  const driver = await User.findByIdAndUpdate(
    id,
    {
      applicationStatus: payload.applicationStatus,
      isAdminVerifiedDriver: payload.isAdminVerifiedDriver,
    },
    { new: true },
  );
  if (!driver) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Driver not found");
  }
  // TODO: need to send the email to the driver

  return driver;
};

/** Driver list page size: default 10, never more than this per request. */
const DRIVER_LIST_MAX_LIMIT = 200;

const toPositiveInt = (value: unknown, fallback: number) => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
};

const getAllDriverFromDB = async (query: Record<string, any>) => {
  // Only pass what this list supports; bad page/limit fall back to safe values.
  const safeQuery: Record<string, unknown> = {
    page: toPositiveInt(query.page, 1),
    limit: Math.min(toPositiveInt(query.limit, 10), DRIVER_LIST_MAX_LIMIT),
    ...(typeof query.searchTerm === "string" && query.searchTerm.trim()
      ? { searchTerm: query.searchTerm }
      : {}),
    ...(typeof query.sort === "string" ? { sort: query.sort } : {}),
  };
  const qb = new QueryBuilder(
    User.find({
      role: USER_ROLES.DRIVER,
      isAdminVerifiedDriver: true,
      applicationStatus: "approved",
    }),
    safeQuery,
  )
    .search(["firstName", "middleName", "lastName", "email", "contact"])
    .sort()
    .paginate();
  const [data, meta] = await Promise.all([
    qb.modelQuery.lean().exec(),
    qb.getPaginationInfo(),
  ]);

  if (!data.length) {
    return { data, meta };
  }

  const assignments = await VehicleAssign.find({
    driverId: { $in: data.map((driver) => driver._id) },
  })
    .populate("vehicleId")
    .lean();

  const assignmentByDriver = new Map(
    assignments.map((assignment) => [String(assignment.driverId), assignment]),
  );

  const enriched = data.map((driver) => ({
    ...driver,
    vehicleAssign: assignmentByDriver.get(String(driver._id)) ?? null,
  }));

  return { data: enriched, meta };
};

export const ApplicationsServices = {
  updateDriverApplicationsStatusToDB,
  getAllDriverFromDB,
};
