import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import QueryBuilder from "../../builder/queryBuilder";
import { IVehicle } from "./vehicle.interface";
import { Vehicle } from "./vehicle.model";
import { redisService } from "../../../redis/redis.service";
import { attachAssignedDriver } from "../../../helpers/vehicleAssignHelper";
import { VEHICLES_CACHE_KEY, VEHICLES_CACHE_TTL } from "./vehicle.constants";
import { VehicleAssign } from "../vehicleassign";
import { notify } from "../notify";
import { businessToday } from "../../../util/businessTime";
import { errorLogger } from "../../../shared/logger";

/** Trips a driver still has to drive (assigned, not finished). */
export const OPEN_TRIP_STATUSES = ["assigned", "confirmed", "in-progress", "trip-started"] as const;

/**
 * QA-14 N-90 / N-38: a vehicle went out of service. Its drivers and staff
 * hear about it, with the upcoming open trips of those drivers. Never throws.
 */
const notifyOutOfService = async (vehicle: Partial<IVehicle> & { _id: unknown }) => {
  try {
    const assigns = await VehicleAssign.find({ vehicleId: String(vehicle._id) }).select("driverId").lean();
    const driverIds = [...new Set(assigns.map((a) => String(a.driverId)))];
    let count = 0;
    if (driverIds.length) {
      // Loaded on use: keeps the booking module out of this import graph.
      const { Booking } = await import("../booking");
      count = await Booking.countDocuments({
        driverId: { $in: driverIds },
        bookingStatus: { $in: OPEN_TRIP_STATUSES },
        serviceDate: { $gte: businessToday() },
      });
    }
    const label = [vehicle.manufacturer, vehicle.model].filter(Boolean).join(" ").trim() || "Vehicle";
    const plate = vehicle.licensePlateNumber ? ` (${vehicle.licensePlateNumber})` : "";
    const vars = { vehicle: `${label}${plate}`, count };
    const at = Date.now();
    // Staff once, each assigned driver once.
    void notify("vehicle.out_of_service", {
      entityType: "vehicle",
      entityId: vehicle._id,
      only: ["dispatch", "admin"],
      vars,
      dedupeKey: `vehicle.out_of_service:${String(vehicle._id)}:${at}`,
    });
    for (const driverId of driverIds) {
      void notify("vehicle.out_of_service", {
        driverId,
        entityType: "vehicle",
        entityId: vehicle._id,
        only: ["driver"],
        vars,
        dedupeKey: `vehicle.out_of_service:${String(vehicle._id)}:${at}:${driverId}`,
      });
    }
  } catch (error) {
    errorLogger.error(`Vehicle out-of-service notice failed for ${String(vehicle._id)}`, error);
  }
};

/** Strict 24-hex check (Types.ObjectId.isValid accepts any 12-char string). */
const assertVehicleId = (id: unknown) => {
  if (typeof id !== "string" || !/^[0-9a-f]{24}$/i.test(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid vehicle id");
  }
  return id;
};

/** Fields an update may change (anything else in the body is ignored). */
const VEHICLE_UPDATE_FIELDS = [
  "manufacturer",
  "model",
  "year",
  "licensePlateNumber",
  "vinNumber",
  "configurationType",
  "maxPassengers",
  "odometer",
  "nextServiceDate",
  "carrierProvider",
  "policyNumber",
  "insuranceExpirationDate",
  "isActive",
] as const;

type VehicleDoc = IVehicle & { _id: unknown };

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const caseInsensitive = (value: string) => ({
  $regex: escapeRegex(value),
  $options: "i",
});

const createVehicleIntoDB = async (payload: IVehicle) => {
  const result = await Vehicle.create(payload);
  await redisService.del(VEHICLES_CACHE_KEY);
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to create vehicle");
  }
  return result;
};

const readQueryString = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

const getAllVehiclesFromDB = async (query: Record<string, unknown> = {}) => {
  const vData = await redisService.get(VEHICLES_CACHE_KEY);
  let result: VehicleDoc[];
  if (vData) {
    result = JSON.parse(vData as string);
  } else {
    result = await Vehicle.find().lean();
    if (!result) {
      throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to get vehicles");
    }
    await redisService.post({
      key: VEHICLES_CACHE_KEY,
      value: JSON.stringify(result),
      expiration: VEHICLES_CACHE_TTL,
    });
  }

  const searchTerm = readQueryString(query.searchTerm).toLowerCase();
  const manufacturer = readQueryString(query.manufacturer).toLowerCase();
  const model = readQueryString(query.model).toLowerCase();
  const year = readQueryString(query.year);

  const vehicles =
    !searchTerm && !manufacturer && !model && !year
      ? result
      : result.filter((vehicle) => {
          if (
            manufacturer &&
            !vehicle.manufacturer?.toLowerCase().includes(manufacturer)
          ) {
            return false;
          }
          if (model && !vehicle.model?.toLowerCase().includes(model)) {
            return false;
          }
          if (year && String(vehicle.year) !== year) {
            return false;
          }
          if (!searchTerm) {
            return true;
          }

          return (
            vehicle.manufacturer?.toLowerCase().includes(searchTerm) ||
            vehicle.model?.toLowerCase().includes(searchTerm) ||
            String(vehicle.year).includes(searchTerm)
          );
        });

  return attachAssignedDriver(vehicles);
};

const getSingleVehicleFromDB = async (id: string) => {
  assertVehicleId(id);
  const vehicle = await Vehicle.findById(id).lean();
  if (!vehicle) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Vehicle not found");
  }

  const [vehicleWithDriver] = await attachAssignedDriver([vehicle]);
  return vehicleWithDriver;
};

const updateVehicleInDB = async (id: string, payload: IVehicle) => {
  assertVehicleId(id);
  const update: Record<string, unknown> = {};
  for (const field of VEHICLE_UPDATE_FIELDS) {
    if (payload?.[field] !== undefined) update[field] = payload[field];
  }
  // QA-14: only a change from in service to out of service is announced.
  const wasActive =
    update.isActive === false
      ? (await Vehicle.findById(id).select("isActive").lean())?.isActive !== false
      : false;
  const data = await Vehicle.findByIdAndUpdate(
    id,
    { $set: update },
    { returnDocument: "after", runValidators: true },
  ).lean();
  await redisService.del(VEHICLES_CACHE_KEY);
  if (!data) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Vehicle not found");
  }
  if (wasActive && data.isActive === false) await notifyOutOfService(data as VehicleDoc);
  return data;
};

const deleteVehicleFromDB = async (id: string) => {
  assertVehicleId(id);
  const data = await Vehicle.findByIdAndDelete(id).lean();
  await redisService.del(VEHICLES_CACHE_KEY);
  if (!data) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Vehicle not found");
  }
  // Drop its driver assignments so drivers don't point at a deleted vehicle.
  await VehicleAssign.deleteMany({ vehicleId: id });
  return data;
};

export const VehicleServices = {
  createVehicleIntoDB,
  getAllVehiclesFromDB,
  getSingleVehicleFromDB,
  updateVehicleInDB,
  deleteVehicleFromDB,
};
