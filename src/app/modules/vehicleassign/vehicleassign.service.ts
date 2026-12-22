import { JwtPayload } from "jsonwebtoken";
import { IVehicleAssign } from "./vehicleassign.interface";
import { VehicleAssign } from "./vehicleassign.model";
import { Types } from "mongoose";
import QueryBuilder from "../../builder/queryBuilder";
import { Driverrating } from "../driverrating";
import { User } from "../user";
import { Vehicle } from "../vehicle";
import ApiError from "../../../errors/ApiErrors";
import { StatusCodes } from "http-status-codes";
import { USER_ROLES } from "../../../enums/user";

/** Strict 24-hex check (Types.ObjectId.isValid accepts any 12-char string). */
const isObjectId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);

const assertId = (value: unknown, label: string) => {
  if (!isObjectId(value)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, `Invalid ${label}`);
  }
  return value;
};

/** Public driver fields (no tokens, Stripe ids or push token). */
const DRIVER_FIELDS = "firstName lastName middleName email contact profile isOnDuty";
const MAX_PAGE_SIZE = 200;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

const refId = (ref: unknown) =>
  ref && typeof ref === "object" && "_id" in ref
    ? String((ref as { _id: unknown })._id)
    : ref
      ? String(ref)
      : "";

/** Average rating per driver for a whole page, in ONE aggregation (was a query per row). */
const averageRatings = async (driverIds: string[]) => {
  const ids = [...new Set(driverIds.filter(isObjectId))];
  if (!ids.length) return new Map<string, number>();
  const rows: { _id: unknown; averageRating: number }[] = await Driverrating.aggregate([
    { $match: { driverId: { $in: ids.map((id) => new Types.ObjectId(id)) } } },
    { $group: { _id: "$driverId", averageRating: { $avg: "$rating" } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), row.averageRating ?? 0]));
};

/** Driver must be a DRIVER account and the vehicle must exist. */
const assertAssignable = async (driverId?: string, vehicleId?: string) => {
  const [driver, vehicle] = await Promise.all([
    driverId ? User.exists({ _id: driverId, role: USER_ROLES.DRIVER }) : true,
    vehicleId ? Vehicle.exists({ _id: vehicleId }) : true,
  ]);
  if (!driver) throw new ApiError(StatusCodes.NOT_FOUND, "Driver not found");
  if (!vehicle) throw new ApiError(StatusCodes.NOT_FOUND, "Vehicle not found");
};

/** One driver per vehicle and one vehicle per driver (what the dashboard shows). */
const assertNotTaken = async (
  driverId: string,
  vehicleId: string,
  exceptId?: string,
) => {
  const notThis = exceptId ? { _id: { $ne: exceptId } } : {};
  const [vehicleTaken, driverTaken] = await Promise.all([
    VehicleAssign.exists({ vehicleId, ...notThis }),
    VehicleAssign.exists({ driverId, ...notThis }),
  ]);
  if (vehicleTaken) {
    throw new ApiError(StatusCodes.CONFLICT, "This vehicle is already assigned to a driver");
  }
  if (driverTaken) {
    throw new ApiError(StatusCodes.CONFLICT, "This driver already has a vehicle");
  }
};

const duplicateToConflict = (error: any) => {
  if (error?.code === 11000) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      "This driver is already assigned to this vehicle",
    );
  }
  throw error;
};

const createVehicleAssignIntoDB = async (
  user: JwtPayload,
  payload: IVehicleAssign,
) => {
  const driverId = assertId(payload?.driverId, "driverId");
  const vehicleId = assertId(payload?.vehicleId, "vehicleId");
  await assertAssignable(driverId, vehicleId);
  await assertNotTaken(driverId, vehicleId);
  // Only these four fields are stored; assignedBy/At come from the server.
  return VehicleAssign.create({
    driverId,
    vehicleId,
    assignedBy: new Types.ObjectId(String(user.id)),
    assignedAt: new Date(),
  }).catch(duplicateToConflict);
};

const getAllVehicleAssignsFromDB = async (query: Record<string, unknown>) => {
  const { searchTerm: _searchTerm, ...rest } = query;
  const safeQuery = {
    ...rest,
    page: toPositiveInt(query.page, 1),
    limit: Math.min(toPositiveInt(query.limit, 10), MAX_PAGE_SIZE),
  };
  const qb = new QueryBuilder(VehicleAssign.find(), safeQuery)
    .filter()
    .sort()
    .paginate()
    .populate(["driverId", "vehicleId"], { driverId: DRIVER_FIELDS });

  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  const ratings = await averageRatings(data.map((item) => refId(item.driverId)));
  const enriched = data.map((item) => {
    const row = item.toObject();
    if (row.driverId && typeof row.driverId === "object") {
      (row.driverId as any).averageRating = ratings.get(refId(row.driverId)) ?? 0;
    }
    return row;
  });

  return { data: enriched, meta };
};

const getSingleVehicleAssignFromDB = async (vehicleAssignId: string) => {
  assertId(vehicleAssignId, "vehicle assignment id");
  const vehicleAssign = await VehicleAssign.findById(vehicleAssignId)
    .populate([{ path: "driverId", select: DRIVER_FIELDS }, { path: "vehicleId" }])
    .lean();

  if (!vehicleAssign) {
    return null;
  }

  const ratings = await averageRatings([refId(vehicleAssign.driverId)]);
  return {
    ...vehicleAssign,
    averageRating: ratings.get(refId(vehicleAssign.driverId)) ?? 0,
  };
};

const updateVehicleAssignIntoDB = async (
  id: string,
  payload: IVehicleAssign,
) => {
  assertId(id, "vehicle assignment id");
  // Only the driver and/or vehicle can change.
  const update: Record<string, string> = {};
  if (payload?.driverId !== undefined) update.driverId = assertId(payload.driverId, "driverId");
  if (payload?.vehicleId !== undefined) update.vehicleId = assertId(payload.vehicleId, "vehicleId");

  const currentAssignment = await VehicleAssign.findById(id).lean();
  if (!currentAssignment) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Vehicle assignment not found");
  }

  const nextDriverId = update.driverId ?? String(currentAssignment.driverId);
  const nextVehicleId = update.vehicleId ?? String(currentAssignment.vehicleId);
  await assertAssignable(update.driverId, update.vehicleId);
  await assertNotTaken(nextDriverId, nextVehicleId, id);

  const vehicleAssign = await VehicleAssign.findByIdAndUpdate(
    id,
    { $set: update },
    { returnDocument: "after", runValidators: true },
  ).catch(duplicateToConflict);

  if (!vehicleAssign) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Vehicle assignment not found");
  }
  return vehicleAssign;
};

const deleteVehicleAssignFromDB = async (id: string) => {
  assertId(id, "vehicle assignment id");
  const data = await VehicleAssign.findByIdAndDelete(id).populate([
    { path: "driverId", select: "firstName lastName email contact" },
    { path: "vehicleId", select: "manufacturer model year licensePlateNumber" },
  ]);
  return data;
};

export const VehicleAssignServices = {
  createVehicleAssignIntoDB,
  getAllVehicleAssignsFromDB,
  getSingleVehicleAssignFromDB,
  updateVehicleAssignIntoDB,
  deleteVehicleAssignFromDB,
};
