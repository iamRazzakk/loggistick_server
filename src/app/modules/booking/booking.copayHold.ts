/**
 * Co-pay hold (Funding Source: "authorize the co-pay at booking").
 *
 * The co-pay is held on the rider's saved card shortly before the trip and
 * captured at the usual moment (arrival or drop-off). Cards keep a hold for
 * about 5 days, so a trip booked further ahead gets its hold when it comes
 * close. A cancelled, declined or no-show trip has its hold released; a late
 * fee is collected as before, never from the hold.
 *
 * One sweep job does the placing and releasing, so every way a trip can be
 * created, approved, moved or closed is covered. New holds need
 * COPAY_HOLD_ENABLED=true; existing ones are always captured or released.
 */
import { Types } from "mongoose";
import config from "../../../config";
import stripe from "../../../config/stripe";
import {
  COPAY_CHARGE,
  finalizePassengerCopay,
  getOrCreateStripeCustomer,
} from "../../../helpers/stripeCopay";
import { notifyScheduleQueue } from "../../../queue/notifySchedule.queue";
import { errorLogger } from "../../../shared/logger";
import { businessToday } from "../../../util/businessTime";
import { isRiderFullyCovered } from "../funding_sources";
import { County } from "../serviceAndTariff";
import { User } from "../user";
import { buildAuditEntry, pushAudit } from "./booking.audit";
import type { CopayHold } from "./booking.interface";
import { Booking } from "./booking.model";

export const COPAY_HOLD_JOB = "copay-holds";
const SWEEP_EVERY_MS = 15 * 60 * 1000;
/** Trips per sweep; the rest wait for the next one. */
const BATCH = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Today and the next 3 days: the hold is still good on the day of the trip. */
const LEAD_DAYS = 3;
/** Older than this it is about to lapse: released, and placed again if needed. */
const MAX_HOLD_MS = 4.5 * DAY_MS;
const STUCK_MS = 10 * 60 * 1000;
const NO_CARD_RETRY_MS = 60 * 60 * 1000;
const FAILED_RETRY_MS = DAY_MS;
const MIN_CENTS = 50;

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const toCents = (amount: unknown) => Math.round((Number(amount) || 0) * 100);

const audit = async (bookingId: string, summary: string) =>
  pushAudit(bookingId, await buildAuditEntry(undefined, "payment", summary));

const setHold = (bookingId: unknown, from: CopayHold["status"], fields: Partial<CopayHold>) =>
  Booking.updateOne(
    { _id: bookingId, "copayHold.status": from },
    {
      $set: Object.fromEntries(
        Object.entries({ at: new Date(), ...fields }).map(([k, v]) => [`copayHold.${k}`, v]),
      ),
    },
  );

/** A trip that may get a hold now (used to find it and again to claim it). */
const holdable = (now = Date.now()): Record<string, unknown> => ({
  isApproved: "approved",
  bookingStatus: { $in: ["confirmed", "assigned"] },
  paymentStatus: { $ne: "paid" },
  passengerCoPay: { $gte: MIN_CENTS / 100 },
  serviceDate: { $gte: businessToday(now), $lte: businessToday(now + LEAD_DAYS * DAY_MS) },
  $or: [
    { "copayHold.status": { $in: [null, "released"] } },
    { "copayHold.status": "placing", "copayHold.at": { $lt: new Date(now - STUCK_MS) } },
    { "copayHold.status": "no_card", "copayHold.at": { $lt: new Date(now - NO_CARD_RETRY_MS) } },
    { "copayHold.status": "failed", "copayHold.at": { $lt: new Date(now - FAILED_RETRY_MS) } },
  ],
});

const placeHold = async (id: unknown) => {
  // Claimed in one step: two servers never hold the same co-pay twice. A stuck
  // claim keeps its attempt number, so Stripe answers with the same hold.
  const stuck = await Booking.findOneAndUpdate(
    { ...holdable(), _id: id, "copayHold.status": "placing" },
    { $set: { "copayHold.at": new Date() } },
    { returnDocument: "after" },
  );
  const trip =
    stuck ??
    (await Booking.findOneAndUpdate(
      { ...holdable(), _id: id },
      {
        $set: { "copayHold.status": "placing", "copayHold.at": new Date() },
        $inc: { "copayHold.attempt": 1 },
        $unset: { "copayHold.amount": 1, "copayHold.intentId": 1, "copayHold.reason": 1 },
      },
      { returnDocument: "after" },
    ));
  if (!trip) return;
  const bookingId = String(trip._id);
  // Fixed when the trip is claimed, so a stuck request is repeated as it was.
  const cents = stuck?.copayHold?.amount ? toCents(stuck.copayHold.amount) : toCents(trip.passengerCoPay);
  if (await isRiderFullyCovered(trip.userId, trip.countyId)) {
    await setHold(bookingId, "placing", { status: "released", reason: "nothing owed" });
    return;
  }
  const rider = await User.findById(trip.userId)
    .select("email firstName middleName lastName stripeCustomerId stripeDefaultPaymentMethodId")
    .lean();
  const card = rider?.stripeDefaultPaymentMethodId;
  if (!rider?.email || !card) {
    await setHold(bookingId, "placing", { status: "no_card", reason: "the rider has no saved card" });
    return;
  }
  await setHold(bookingId, "placing", { amount: cents / 100 });
  try {
    const intent = await stripe.paymentIntents.create(
      {
        amount: cents,
        currency: "usd",
        customer: await getOrCreateStripeCustomer(rider),
        payment_method: card,
        capture_method: "manual",
        off_session: true,
        confirm: true,
        metadata: { bookingId, charge: COPAY_CHARGE, userId: String(trip.userId) },
      },
      { idempotencyKey: `copay-hold-${bookingId}-${trip.copayHold?.attempt ?? 1}` },
    );
    if (intent.status !== "requires_capture") {
      await stripe.paymentIntents.cancel(intent.id).catch(() => undefined);
      throw Object.assign(new Error(intent.status), { code: intent.status, type: "StripeCardError" });
    }
    await setHold(bookingId, "placing", { status: "held", intentId: intent.id, reason: "" });
    await audit(bookingId, `Co-pay hold of ${usd(cents)} placed on the saved card`);
  } catch (error) {
    const e = error as { code?: string; type?: string; message?: string };
    // No clear answer (network, Stripe down): stays "placing" and the same
    // request is repeated, so a hold that did go through is found again.
    if (!["StripeCardError", "StripeInvalidRequestError", "StripeIdempotencyError"].includes(e.type ?? "")) {
      throw error;
    }
    const reason = e.code === "card_declined" ? "the card was declined" : `the card could not be held (${e.code ?? e.type})`;
    await setHold(bookingId, "placing", { status: "failed", reason });
    await audit(bookingId, `Co-pay hold of ${usd(cents)} not placed: ${reason}`);
  }
};

type HeldTrip = { _id: unknown; copayHold?: CopayHold };

const releaseHold = async (trip: HeldTrip, reason: string) => {
  const intentId = trip.copayHold?.intentId;
  if (!intentId) return;
  try {
    await stripe.paymentIntents.cancel(intentId);
  } catch (error) {
    // Already captured or lapsed: record what Stripe says. Else the next sweep retries.
    const { status } = await stripe.paymentIntents.retrieve(intentId);
    if (status === "succeeded") {
      await setHold(trip._id, "held", { status: "captured" });
      return;
    }
    if (status !== "canceled") throw error;
  }
  const done = await setHold(trip._id, "held", { status: "released", reason });
  if (done.modifiedCount) {
    await audit(String(trip._id), `Co-pay hold of ${usd(toCents(trip.copayHold?.amount))} released: ${reason}`);
  }
};

/**
 * Collects a co-pay from its hold.
 * - "captured": the trip is paid.
 * - "none": there is no usable hold, charge the card as usual.
 * - "unknown": Stripe gave no clear answer. The card must NOT be charged as
 *   well, or the rider could pay twice.
 */
export const captureCopayHold = async (
  bookingId: string,
  hold: CopayHold | null | undefined,
  amount: number,
): Promise<"captured" | "none" | "unknown"> => {
  if (hold?.status !== "held" || !hold.intentId) return "none";
  const cents = toCents(amount);
  try {
    if (cents > toCents(hold.amount) || cents < MIN_CENTS) {
      await releaseHold({ _id: bookingId, copayHold: hold }, "the co-pay changed");
      const now = await stripe.paymentIntents.retrieve(hold.intentId);
      if (now.status !== "succeeded") return "none";
    }
    let intent;
    try {
      intent = await stripe.paymentIntents.capture(
        hold.intentId,
        { amount_to_capture: cents },
        { idempotencyKey: `copay-capture-${hold.intentId}-${cents}` },
      );
    } catch {
      intent = await stripe.paymentIntents.retrieve(hold.intentId);
    }
    if (intent.status === "canceled") {
      await setHold(bookingId, "held", { status: "released", reason: "the hold lapsed" });
      return "none";
    }
    if (intent.status !== "succeeded") return "unknown";
    // The trip is marked paid first: if this stops halfway, a hold that still
    // reads "held" is found captured in Stripe, never charged a second time.
    await finalizePassengerCopay({
      bookingId,
      txnNumber: intent.id,
      amountPaid: intent.amount_received / 100,
    });
    await setHold(bookingId, "held", { status: "captured", amount: intent.amount_received / 100 });
    return "captured";
  } catch (error) {
    errorLogger.error(`Co-pay hold capture failed for booking ${bookingId}`, error);
    return "unknown";
  }
};

/** One by one: a trip that fails is logged and the others still go through. */
const each = async <T extends { _id: unknown }>(rows: T[], work: (row: T) => Promise<void>) => {
  for (const row of rows) {
    try {
      await work(row);
    } catch (error) {
      errorLogger.error(`Co-pay hold sweep failed for booking ${String(row._id)}`, error);
    }
  }
};

export const sweepCopayHolds = async (now = Date.now()) => {
  const done = (await Booking.find({
    "copayHold.status": "held",
    $or: [
      { paymentStatus: "paid" },
      { bookingStatus: { $in: ["pending", "cancelled", "no-show", "completed"] } },
      { isApproved: "rejected" },
      { "copayHold.at": { $lt: new Date(now - MAX_HOLD_MS) } },
    ],
  })
    .select("copayHold paymentStatus bookingStatus")
    .limit(BATCH)
    .lean()) as unknown as (HeldTrip & { paymentStatus?: string; bookingStatus?: string })[];
  await each(done, (trip) =>
    releaseHold(
      trip,
      trip.paymentStatus === "paid"
        ? "nothing left to collect"
        : ["pending", "cancelled", "no-show", "completed"].includes(String(trip.bookingStatus))
          ? "the trip is no longer going ahead as booked"
          : "it was about to lapse",
    ),
  );
  if (!config.stripe.copayHoldEnabled) return { released: done.length, tried: 0 };

  const sources = (await County.find({ authorizeCopayAtBooking: true }).select("_id").lean()) as unknown as {
    _id: Types.ObjectId;
  }[];
  if (!sources.length) return { released: done.length, tried: 0 };
  const due = await Booking.find({ ...holdable(now), countyId: { $in: sources.map((c) => c._id) } })
    .select("_id")
    .sort({ serviceDate: 1 })
    .limit(BATCH)
    .lean();
  await each(due, (trip) => placeHold(trip._id));
  return { released: done.length, tried: due.length };
};

export const startCopayHoldSweep = async () => {
  try {
    await notifyScheduleQueue.upsertJobScheduler(
      COPAY_HOLD_JOB,
      { every: SWEEP_EVERY_MS },
      { name: COPAY_HOLD_JOB, data: {} },
    );
  } catch (error) {
    errorLogger.error("Co-pay hold sweep not started", error);
  }
};
