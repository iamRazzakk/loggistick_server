/**
 * Public API of the drivertracking module — on-duty GPS points (Redis buffer,
 * flushed to hourly MongoDB buckets every 5 minutes, kept 90 days).
 *
 * Other modules and infrastructure code import from here only. HTTP routes are
 * mounted by src/app/routes/index.ts; worker entry points live in jobs.ts.
 */
export { DriverLocation } from "./drivertracking.model";
export {
  DRIVER_TRACKING_QUEUE,
  DRIVER_TRACKING_SCHEDULER_ID,
  FLUSH_DRIVER_TRACKING_JOB,
  TRACKING_FLUSH_EVERY_MS,
} from "./drivertracking.constants";
export { latestDriverPositions } from "./drivertracking.cache";
export { gpsMilesBetween, type GpsMiles } from "./drivertracking.mileage";
export { recordTripFix } from "./drivertracking.tripFix";
