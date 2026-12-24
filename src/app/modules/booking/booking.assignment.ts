/**
 * QA 2026-12-22: what changes on a booking when its driver changes, and the
 * plain-sentence warnings staff see in the one toast after an action.
 *
 * - `vehicleId` / `vehicle` come from the driver's current vehicle at assign
 *   time; unassign clears them, reassign replaces them.
 * - `assignSeq` goes up by one on every assign / unassign / reassign (single
 *   and bulk), so a notification dedupe key can tell a real reassignment
 *   from the same assignment sent twice.
 */
import { Types } from "mongoose";
import { errorLogger } from "../../../shared/logger";
import { User } from "../user";
import { VehicleAssign } from "../vehicleassign";
import { Vehicle } from "../vehicle";
import { Mobility } from "../serviceAndTariff";
import { vehicleFits, VehicleSpec } from "./booking.vehicleFit";
import { clockToMinutes } from "../appApi";
import type { BookingVehicle } from "./booking.interface";
import { Booking } from "./booking.model";
import { tripNumber } from "./booking.notificationCopy";

/** 630 → "10:30 AM" (same format as the pickup suggestion; kept local so
 * this file does not load the pricing / contract-rule modules). */
const minutesToClock12 = (minutes: number) => {
  const h24 = Math.floor(minutes / 60) % 24;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(minutes % 60).padStart(2, "0")} ${h24 >= 12 ? "PM" : "AM"}`;
};

/** Mutation responses: `{ success, message, data, warnings? }`. */
export type MutationWarnings = string[];

const idText = (value: unknown) =>
  value == null || value === "" ? "" : String((value as { _id?: unknown })._id ?? value);

/** True when the request puts a different driver (or none) on the trip. */
export const driverChanges = (existingDriverId: unknown, nextDriverId: unknown) =>
  nextDriverId !== undefined && idText(nextDriverId) !== idText(existingDriverId);

/** The driver's current vehicle, or nulls when they have none. */
export const driverVehicle = async (
  driverId: unknown,
): Promise<{ vehicleId: Types.ObjectId | null; vehicle: BookingVehicle | null }> => {
  const id = idText(driverId);
  if (!/^[0-9a-f]{24}$/i.test(id)) return { vehicleId: null, vehicle: null };
  const link = (await VehicleAssign.findOne({ driverId: new Types.ObjectId(id) })
    .sort({ assignedAt: -1 })
    .select("vehicleId")
    .lean()) as { vehicleId?: Types.ObjectId } | null;
  if (!link?.vehicleId) return { vehicleId: null, vehicle: null };
  const v = (await Vehicle.findById(link.vehicleId)
    .select("manufacturer model licensePlateNumber color")
    .lean()) as {
    _id: Types.ObjectId;
    manufacturer?: string;
    model?: string;
    licensePlateNumber?: string;
    color?: string;
  } | null;
  if (!v) return { vehicleId: null, vehicle: null };
  const text = (s?: string) => (s && s.trim() ? s.trim() : null);
  return {
    vehicleId: v._id,
    vehicle: {
      make: text(v.manufacturer),
      model: text(v.model),
      color: text(v.color),
      plate: text(v.licensePlateNumber),
    },
  };
};

/**
 * Fields to save with a driver change: the new driver's vehicle (or none on
 * unassign). `assignSeq` is incremented separately with `$inc`.
 */
export const assignmentFields = async (nextDriverId: unknown) => {
  if (!idText(nextDriverId)) return { vehicleId: null, vehicle: null };
  return driverVehicle(nextDriverId);
};

/** The driver's vehicle, or null when they have none that is in service. */
export const workingVehicle = async (driverId: unknown): Promise<VehicleSpec | null> => {
  const { vehicleId } = await driverVehicle(driverId);
  if (!vehicleId) return null;
  const v = (await Vehicle.findById(vehicleId)
    .select("isActive configurationType wheelchairCapacity rampOrLift hasSecurement")
    .lean()) as (VehicleSpec & { isActive?: boolean }) | null;
  return v && v.isActive !== false ? v : null;
};

/** "Wheelchair" for a booking's mobility id; "" when it can't be read. */
const mobilityName = async (mobilityId: unknown): Promise<string> => {
  const id = idText(mobilityId);
  if (!/^[0-9a-f]{24}$/i.test(id)) return "";
  const m = (await Mobility.findById(id).select("name").lean()) as { name?: string } | null;
  return m?.name ?? "";
};

/** `$inc` part of the update for a driver change. */
export const ASSIGN_SEQ_INC = { $inc: { assignSeq: 1 } } as const;

const driverName = async (driverId: string) => {
  const u = (await User.findById(driverId).select("firstName lastName").lean()) as
    | { firstName?: string; lastName?: string }
    | null;
  return [u?.firstName, u?.lastName].filter(Boolean).join(" ").trim() || "The driver";
};

const usDate = (value: Date) => {
  const d = new Date(value);
  return `${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}/${d.getUTCFullYear()}`;
};

/** One warning check; a failed lookup never fails the request. */
const safely = async <T>(what: string, work: () => Promise<T>, fallback: T): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    errorLogger.error(`Booking warning check failed (${what})`, error);
    return fallback;
  }
};

/** Driver has another open trip this close to the pickup = overlap. */
export const OVERLAP_MINUTES = 60;
const CLOSED = ["cancelled", "completed", "trip-completed", "no-show"] as const;

/**
 * Warnings after a driver is put on a trip (assign or reassign). Off duty
 * (allowed when the pickup is far enough ahead), an overlapping trip, and a
 * required driver document that expires within 7 days.
 */
export const assignWarnings = async (params: {
  bookingId: unknown;
  driverId: unknown;
  serviceDate?: string;
  pickupTime?: string;
  onDuty: boolean;
  mobilityRequirements?: unknown;
}): Promise<MutationWarnings> => {
  const driverId = idText(params.driverId);
  if (!driverId) return [];
  const warnings: MutationWarnings = [];
  const name = await safely("driver name", () => driverName(driverId), "The driver");

  if (!params.onDuty) {
    warnings.push(`${name} is off duty.`);
  }

  const pickup = clockToMinutes(String(params.pickupTime ?? ""));
  if (pickup != null && params.serviceDate) {
    const others = await safely(
      "overlapping trips",
      async () =>
        (await Booking.find({
          _id: { $ne: params.bookingId },
          driverId: new Types.ObjectId(driverId),
          serviceDate: params.serviceDate,
          bookingStatus: { $nin: [...CLOSED] },
        })
          .select("pickupTime")
          .lean()) as { _id: unknown; pickupTime?: string }[],
      [] as { _id: unknown; pickupTime?: string }[],
    );
    const clash = (others ?? []).find((o) => {
      const t = clockToMinutes(String(o.pickupTime ?? ""));
      return t != null && Math.abs(t - pickup) < OVERLAP_MINUTES;
    });
    if (clash) {
      const at = clockToMinutes(String(clash.pickupTime));
      warnings.push(
        `${name} already has trip #${tripNumber(clash._id)} at ${at == null ? clash.pickupTime : minutesToClock12(at)}, less than an hour from this pickup.`,
      );
    }
  }

  // QA 23 Dec 2026: a driver without a (working) vehicle can't run the trip.
  const vehicle = await safely("driver vehicle", () => workingVehicle(driverId), undefined);
  if (vehicle === null) {
    warnings.push(`${name} has no active vehicle.`);
  } else if (vehicle !== undefined) {
    const mobility = await safely("mobility", () => mobilityName(params.mobilityRequirements), "");
    if (!vehicleFits(vehicle, mobility)) {
      warnings.push(`${name}'s vehicle may not fit a ${mobility} rider.`);
    }
  }

  const expiring = await safely(
    "expiring documents",
    async () => {
      const { expiringRequiredDocuments } = await import("../driverDocuments");
      return typeof expiringRequiredDocuments === "function"
        ? await expiringRequiredDocuments(driverId, 7)
        : [];
    },
    [] as { name: string; expiresOn: Date }[],
  );
  for (const doc of expiring) {
    warnings.push(`${name}'s ${doc.name} expires on ${usDate(doc.expiresOn)}.`);
  }
  return warnings;
};
