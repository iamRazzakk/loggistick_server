/**
 * Public API of the driverduty module — Driver on/off duty state (Redis cache + queue flush).
 *
 * Other modules and infrastructure code import from here only, never from the
 * files inside this folder. If this module moves to its own service, this file
 * is the contract to replace with a client. HTTP routes are not exported here;
 * they are mounted by src/app/routes/index.ts.
 */
export { isDriverOnDuty } from "./driverduty.cache";
export {
  DRIVER_DUTY_QUEUE,
  DRIVER_POPULATE_FIELDS,
  FLUSH_DRIVER_DUTY_JOB,
} from "./driverduty.constants";
// Last: the processor loads the duty queue, which imports the constants above.
export { endDutyIfOnDuty } from "./driverduty.processor";
export { onDutyDriverIds } from "./driverduty.onDuty";
