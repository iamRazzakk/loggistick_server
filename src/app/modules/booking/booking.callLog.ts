import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../errors/ApiErrors";
import { addScopeToFilter, getDataScope } from "../../../helpers/dataScope";
import { buildAuditEntry, pushAudit } from "./booking.audit";
import { Booking } from "./booking.model";

export const CALL_OUTCOMES = ["reached", "voicemail", "no_answer", "retry"] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];

const WORDS: Record<CallOutcome, string> = {
  reached: "reached",
  voicemail: "left a voicemail",
  no_answer: "no answer",
  retry: "call again later",
};

/**
 * QA 25 Dec 2026: staff record how a call to the rider went. It is one line in
 * the trip's audit trail (who, when, result, note); the trip is not changed.
 */
export const logRiderCall = async (
  user: JwtPayload,
  bookingId: string,
  payload: { outcome: CallOutcome; note?: string },
) => {
  const filter: Record<string, unknown> = { _id: bookingId };
  addScopeToFilter(filter, await getDataScope(user));
  if (!/^[0-9a-f]{24}$/i.test(bookingId) || !(await Booking.exists(filter))) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Booking not found");
  }
  const entry = await buildAuditEntry(user, "rider_call", `Called the rider: ${WORDS[payload.outcome]}`, {
    note: payload.note,
  });
  await pushAudit(bookingId, entry);
  return { at: entry.at, summary: entry.summary, note: entry.note };
};
