/**
 * Public API of the tripActivity module — trip steps for "Recent Activity"
 * (on the way, arrived, onboard, dropped off). HTTP routes are mounted by
 * src/app/routes/index.ts.
 */
export {
  TripActivityServices,
  tripActivityTypeFor,
} from "./tripActivity.service";
export type { TripActivityType } from "./tripActivity.interface";
