/**
 * QA 2026-12-22 (F): the Funding Source's cancellation and no-show rules in
 * plain sentences, for the cancel dialog (no-show rules shown separately).
 * Same settings as the charge itself (`cancellationNoShow`, see cancelCharges).
 */
import { Types } from "mongoose";
import { County } from "../serviceAndTariff";
import type { ChargeOutcome } from "./pricing/tripPricing";

export type CancelRules = { cancel: string[]; noShow: string[] };

type Fees = {
  freeCancellationWindowHours?: number | null;
  lateCancellationPassenger?: number | null;
  lateCancellationFundingSource?: number | null;
  noShowPassenger?: number | null;
  noShowFundingSource?: number | null;
};

const money = (n: number) => `$${n.toFixed(2)}`;

const hoursText = (h: number) => {
  const total = Math.round(h * 60);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  const parts: string[] = [];
  if (hours) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  return parts.join(" ") || "0 minutes";
};

/** "the rider pays $5.00 and the Funding Source pays $25.00" (who pays per outcome). */
const whoPays = (
  rider: number | null | undefined,
  fundingSource: number | null | undefined,
  outcome: ChargeOutcome,
  sourceName: string,
) => {
  const riderPart =
    rider == null ? "the rider pays the trip co-pay" : rider > 0 ? `the rider pays ${money(rider)}` : "the rider pays nothing";
  const sourcePart =
    fundingSource == null
      ? `${sourceName} pays its share of the trip fare`
      : fundingSource > 0
        ? `${sourceName} pays ${money(fundingSource)}`
        : `${sourceName} pays nothing`;
  switch (outcome) {
    case "none":
      return "nobody is charged";
    case "passenger_only":
      return `${riderPart}; ${sourceName} is not charged`;
    case "funding_source_only":
      return `${sourcePart}; the rider is not charged`;
    default:
      return `${riderPart} and ${sourcePart}`;
  }
};

/** Pure: sentences from the settings (exported for tests). */
export const describeCancelRules = (params: {
  fees?: Fees | null;
  fundingSourceName?: string | null;
  cancellationOutcome?: ChargeOutcome | null;
  noShowOutcome?: ChargeOutcome | null;
}): CancelRules => {
  const name = params.fundingSourceName?.trim() || "the Funding Source";
  const fees = params.fees;
  if (!fees) {
    return {
      cancel: [`No cancellation charges are set up for ${name}. Cancelling keeps the trip's quoted fare.`],
      noShow: [`No no-show charges are set up for ${name}. A no-show keeps the trip's quoted fare.`],
    };
  }
  const windowHours = Math.max(0, fees.freeCancellationWindowHours ?? 2);
  const late = whoPays(
    fees.lateCancellationPassenger,
    fees.lateCancellationFundingSource,
    params.cancellationOutcome ?? "both",
    name,
  );
  const cancel =
    windowHours > 0
      ? [
          `Cancelling at least ${hoursText(windowHours)} before pickup is free.`,
          `Cancelling later than that: ${late}.`,
        ]
      : ["Cancelling before the pickup time is free.", `Cancelling after the pickup time: ${late}.`];
  const noShow = [
    `No-show (the driver arrived and the rider did not come): ${whoPays(
      fees.noShowPassenger,
      fees.noShowFundingSource,
      params.noShowOutcome ?? "both",
      name,
    )}.`,
    // Nobody pays: a sentence about the charge would contradict the line above.
    ...(params.noShowOutcome === "none"
      ? []
      : [
          "The no-show charge applies whenever the trip is marked as a no-show, however early it was booked.",
        ]),
  ];
  return { cancel, noShow };
};

/** Rules for this booking's Funding Source (county settings). */
export const cancelRules = async (booking: {
  countyId?: Types.ObjectId | unknown;
  cancellationOutcome?: ChargeOutcome;
  noShowOutcome?: ChargeOutcome;
}): Promise<CancelRules> => {
  const county = booking.countyId
    ? ((await County.findById(booking.countyId)
        .select("name cancellationNoShow")
        .lean()) as { name?: string; cancellationNoShow?: Fees } | null)
    : null;
  return describeCancelRules({
    fees: county?.cancellationNoShow,
    fundingSourceName: county?.name,
    cancellationOutcome: booking.cancellationOutcome,
    noShowOutcome: booking.noShowOutcome,
  });
};
