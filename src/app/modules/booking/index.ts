/**
 * Public API of the booking module — Booking domain: trips, pricing, dispatch events.
 *
 * Other modules and infrastructure code import from here only, never from the
 * files inside this folder. If this module moves to its own service, this file
 * is the contract to replace with a client. HTTP routes are not exported here;
 * they are mounted by src/app/routes/index.ts.
 */
export { Booking } from "./booking.model";
export type { IBooking } from "./booking.interface";
export { emitBookingStatus } from "./booking.events";
export { buildTripContext, copayPaidCopy } from "./booking.notificationCopy";
export { countyIdsFromQuery, pendingReviewFilter } from "./booking.query";
export { showReturnLegTime } from "./booking.returnTime";
export { registerBookingLocationSocket } from "./booking.socket";
export { presentBookingForViewer, withBookingFields } from "./booking.presenter";
export { bracketError } from "./pricing/tripPricing";
export { decodePolyline } from "./pricing/routeLine";
export { isLngLat } from "./pricing/tripDistance";
export type { LngLat } from "./pricing/tripDistance";
export type {
  ChargeOutcome,
  MileageBracket,
  MileageRounding,
  MileageRoundingRule,
  MileageSource,
  PriceMethod,
  RateCard,
} from "./pricing/tripPricing";
