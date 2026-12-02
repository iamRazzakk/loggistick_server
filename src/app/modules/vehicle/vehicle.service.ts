import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import QueryBuilder from "../../builder/queryBuilder";
import { IVehicle } from "./vehicle.interface";
import { Vehicle } from "./vehicle.model";
import { redisService } from "../../../redis/redis.service";
import { attachAssignedDriver } from "../../../helpers/vehicleAssignHelper";
import { VEHICLES_CACHE_KEY, VEHICLES_CACHE_TTL } from "./vehicle.constants";
import { VehicleAssign } from "../vehicleassign";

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
  const data = await Vehicle.findByIdAndUpdate(
    id,
    { $set: update },
    { new: true, runValidators: true },
  ).lean();
  await redisService.del(VEHICLES_CACHE_KEY);
  if (!data) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Vehicle not found");
  }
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
