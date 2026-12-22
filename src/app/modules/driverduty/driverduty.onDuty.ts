/**
 * One definition of "on duty" for staff screens (QA 12/22 round 3, R3-2):
 * a driver is on duty while a duty session is open, i.e. a DriverDuty row
 * with `isOnDuty: true` once pending toggles are written. Operations
 * ("On Duty Now", GET /driver-duty/active) and the Drivers page
 * (GET /applications/drivers) both use this file, so they count the same
 * drivers. `User.isOnDuty` is only a copy and can be left behind (e.g. the
 * duty cache was lost before a toggle reached the database).
 */
import { Types } from "mongoose";
import { listDirtyDrivers } from "./driverduty.cache";
import { DriverDuty } from "./driverduty.model";
import { flushDutyToDB } from "./driverduty.processor";

/** DriverDuty rows of drivers who are on duty now. */
export const ON_DUTY_ROWS = { isOnDuty: true } as const;

/** Write duty toggles that are still only in the cache (all, or these drivers'). */
export const flushPendingDuty = async (driverIds?: string[]) => {
  const ids = driverIds?.length ? driverIds : await listDirtyDrivers();
  if (!ids.length) return;
  await Promise.all(ids.map((id) => flushDutyToDB(id).catch(() => undefined)));
};

/** Which of these drivers are on duty now (ids as strings). */
export const onDutyDriverIds = async (driverIds: unknown[]) => {
  const ids = [...new Set(driverIds.map((id) => String(id ?? "")))].filter((id) =>
    /^[0-9a-f]{24}$/i.test(id),
  );
  if (!ids.length) return new Set<string>();
  // A cache outage still answers from the saved rows.
  await flushPendingDuty().catch(() => undefined);
  const rows = await DriverDuty.find({
    ...ON_DUTY_ROWS,
    driverId: { $in: ids.map((id) => new Types.ObjectId(id)) },
  })
    .select("driverId")
    .lean();
  return new Set(rows.map((row) => String(row.driverId)));
};
