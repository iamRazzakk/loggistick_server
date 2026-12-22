/**
 * Will Call return (QA-10): the rider taps "Request Return Ride" when ready
 * to go back. Dispatch gets an actionable notice that opens the return leg
 * (notify "trip.will_call_requested"),
 * then activates it with a pickup time and assigns a driver (PATCH). The
 * same request twice sends one notice; dispatch can also activate the leg
 * when the rider phones in.
 */
import { assertRecordInScope, getDataScope } from "../../../helpers/dataScope";
import { JwtPayload } from "jsonwebtoken";
import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { Booking } from "./booking.model";
import { presentBookingForViewer } from "./booking.presenter";
import { buildAuditEntry, pushAudit } from "./booking.audit";
import { noticeWillCallRequested } from "./booking.notify";

const CLOSED = ["cancelled", "completed", "no-show", "trip-completed"];

export const requestWillCallReturn = async (user: JwtPayload, id: string) => {
  if (!Types.ObjectId.isValid(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid booking id");
  }
  const leg = await Booking.findById(id);
  if (!leg) throw new ApiError(StatusCodes.NOT_FOUND, "Booking not found");
  assertRecordInScope(await getDataScope(user), leg.countyId, "Booking not found");
  if (user.role === USER_ROLES.USER && String(leg.userId) !== String(user.id)) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You can only request your own return ride");
  }
  if (!leg.willCall) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "This trip is not a Will Call return.");
  }
  if (CLOSED.includes(leg.bookingStatus)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, `This return ride is ${leg.bookingStatus}.`);
  }
  if (leg.willCallStatus === "activated") {
    throw new ApiError(StatusCodes.CONFLICT, "Dispatch has already scheduled this return ride.");
  }
  // First request only flips the state and notifies; a repeat is a no-op.
  const updated = await Booking.findOneAndUpdate(
    { _id: leg._id, willCallStatus: "awaiting" },
    { $set: { willCallStatus: "requested", willCallRequestedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (updated) {
    await pushAudit(
      String(leg._id),
      await buildAuditEntry(user, "will_call_requested", "Return ride requested (Will Call)"),
    );
    // QA-14 N-58: dispatch dashboard (urgent, needs acknowledging) and the
    // rider's confirmation, from Notification Management; + N-61 timer.
    void noticeWillCallRequested(updated, user, updated.willCallRequestedAt ?? new Date());
  }
  const current = updated ?? (await Booking.findById(id));
  return presentBookingForViewer(current?.toObject(), user.role);
};
