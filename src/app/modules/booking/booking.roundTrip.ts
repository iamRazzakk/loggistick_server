/**
 * Round trips (QA-09/10/11/12): one reservation, two trip records.
 *
 * The outbound and the return leg are separate bookings with their own id,
 * date, time, mileage, fare, co-pay, payment, driver and status, linked by
 * `reservationId` / `linkedLegId`. A return with no time is a Will Call: it
 * exists from the start ("Awaiting Will Call") but cannot be dispatched
 * until dispatch activates it with a pickup time.
 */
import { clockToMinutes } from "../appApi";
import type { TripQuote } from "./pricing/tripQuote";

export const WILL_CALL = "WILL CALL";
export const DEFAULT_MIN_RETURN_GAP_MINUTES = 30;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Whole days from `a` to `b` ("YYYY-MM-DD"). */
const daysBetween = (a: string, b: string) =>
  Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000,
  );

const gapText = (minutes: number) => {
  if (minutes % 60 === 0 && minutes >= 60) {
    const h = minutes / 60;
    return `${h} hour${h === 1 ? "" : "s"}`;
  }
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
};

/**
 * Return pickup vs. appointment, on full date + time (10 PM appointment,
 * 8 AM return the next morning is fine). Null when fine.
 */
export const returnScheduleError = (input: {
  serviceDate: string;
  appointmentTime: string;
  returnDate?: string;
  returnTime?: string;
  minGapMinutes?: number;
}): string | null => {
  if (!input.returnTime) return null; // Will Call
  const returnDate = input.returnDate || input.serviceDate;
  if (!DAY_RE.test(returnDate)) return "Return pickup date must be YYYY-MM-DD.";
  const back = clockToMinutes(input.returnTime);
  const appt = clockToMinutes(input.appointmentTime);
  if (back == null) return "Return pickup time must be HH:mm or h:mm AM/PM.";
  if (appt == null) return null; // reported by the appointment check
  const days = daysBetween(input.serviceDate, returnDate);
  if (!Number.isFinite(days) || days < 0) {
    return "Return pickup date can't be before the trip date.";
  }
  const gap = Math.max(0, input.minGapMinutes ?? DEFAULT_MIN_RETURN_GAP_MINUTES);
  const minutesAfter = days * 1440 + back - appt;
  if (minutesAfter < gap) {
    return `Return pickup must be at least ${gapText(gap)} after the appointment time.`;
  }
  return null;
};

/** One leg of a round-trip quote, shaped like a one-way quote. */
export const legQuote = (quote: TripQuote, index: 0 | 1): TripQuote => {
  const leg = quote.legs[index] ?? quote.legs[0];
  const charge = leg.fundingSourceCharge;
  const copay = leg.passengerCoPay;
  return {
    ...quote,
    fundingSourceCharge: charge,
    organizationContribution: charge,
    passengerCoPay: copay,
    zoneCoPay: copay,
    totalPrice: Math.round((charge + copay) * 100) / 100,
    milesPrice: Number(leg.billingMileage.toFixed(2)),
    zone: leg.zone,
    priceMethod: leg.priceMethod,
    legs: [{ ...leg, leg: "outbound" }],
    calculatedRouteMileage: leg.calculatedRouteMileage,
    straightLineMileage: leg.straightLineMileage,
    billingMileage: leg.billingMileage,
    billingMileageSource: leg.billingMileageSource,
    actualGpsMileage: index === 0 ? quote.actualGpsMileage : null,
  };
};

/** Adds a per-trip amount (e.g. companion charge) to a leg's payer charge. */
export const addPayerCharge = (quote: TripQuote, amount: number): TripQuote => {
  if (!(amount > 0)) return quote;
  const charge = Math.round((quote.fundingSourceCharge + amount) * 100) / 100;
  return {
    ...quote,
    fundingSourceCharge: charge,
    organizationContribution: charge,
    totalPrice: Math.round((charge + quote.passengerCoPay) * 100) / 100,
  };
};

/** Fields the return leg gets from the outbound one, reversed. */
export const returnLegFields = <T extends Record<string, any>>(outbound: T) => {
  const willCall = !outbound.returnTime;
  const date = outbound.returnDate || outbound.serviceDate;
  return {
    pickupLocation: outbound.dropOffLocation,
    dropOffLocation: outbound.pickupLocation,
    pickupAddress: outbound.dropOffAddress,
    dropOffAddress: outbound.pickupAddress,
    serviceDate: date,
    pickupTime: willCall ? WILL_CALL : outbound.returnTime,
    // A return has no appointment; the field holds its pickup time.
    appointmentTime: willCall ? WILL_CALL : outbound.returnTime,
    willCall,
    willCallStatus: willCall ? ("awaiting" as const) : undefined,
  };
};
