import Stripe from "stripe";
import { Types } from "mongoose";
import stripe from "../config/stripe";
import config from "../config";
import { User } from "../app/modules/user";
import {
  Booking,
  buildTripContext,
  copayPaidCopy,
  emitBookingStatus,
} from "../app/modules/booking";
import { Payment } from "../app/modules/payment";
import {
  emitToUsers,
  notifyAllAdmins,
  sendNotifications,
} from "./notificationsHelper";
import { logger } from "../shared/logger";
import { notify } from "../app/modules/notify";

/** "$12.50", or "" when there is no amount (template text drops it). */
export const usd = (amount?: number | null) =>
  typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? `$${amount.toFixed(2)}` : "";

/** Trip fields the QA-14 notices need ({{tripNo}}, rider, Funding Source…). */
export const NOTICE_BOOKING_FIELDS =
  "userId driverId countyId serviceDate pickupTime pickupAddress dropOffAddress passengerCoPay";

export const COPAY_CHARGE = "passenger-copay";

/** Strict 24-hex check (Types.ObjectId.isValid also accepts any 12-char string). */
export const isObjectIdString = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);

/** Stripe's minimum card charge in USD. */
const MIN_CHARGE_USD = 0.5;

/** Amount in cents, or null when it is not a chargeable USD amount. */
const toChargeCents = (amount: unknown): number | null => {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return null;
  if (amount < MIN_CHARGE_USD) return null;
  return Math.round(amount * 100);
};

type RiderForStripe = {
  _id: Types.ObjectId;
  email?: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  stripeCustomerId?: string;
};

export const stripeId = (value: unknown): string | undefined => {
  if (typeof value === "string" && value) return value;
  if (
    value &&
    typeof value === "object" &&
    "id" in value &&
    typeof (value as { id: unknown }).id === "string"
  ) {
    return (value as { id: string }).id;
  }
  return undefined;
};

const riderName = (user: RiderForStripe) =>
  [user.firstName, user.middleName, user.lastName]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");

export const getOrCreateStripeCustomer = async (user: RiderForStripe) => {
  if (user.stripeCustomerId) {
    try {
      const existing = await stripe.customers.retrieve(user.stripeCustomerId);
      if (!("deleted" in existing && existing.deleted)) {
        return existing.id;
      }
    } catch {
      // Customer is missing in Stripe. Create a new one below.
    }
  }

  const customer = await stripe.customers.create({
    email: user.email,
    name: riderName(user) || undefined,
    metadata: { userId: String(user._id) },
  });

  await User.updateOne(
    { _id: user._id },
    { $set: { stripeCustomerId: customer.id } },
  );

  return customer.id;
};

export const saveUserPaymentMethod = async (
  userId: string,
  customerId?: string | null,
  paymentMethodId?: string | null,
) => {
  if (!userId || !customerId) return;

  let pmId = paymentMethodId ?? undefined;
  if (!pmId) {
    const listed = await stripe.paymentMethods.list({
      customer: customerId,
      type: "card",
      limit: 1,
    });
    pmId = listed.data[0]?.id;
  }
  if (!pmId) return;

  try {
    await stripe.paymentMethods.update(pmId, { allow_redisplay: "always" });
  } catch {
    // The card can still be charged even if redisplay cannot be updated.
  }

  try {
    await stripe.customers.update(customerId, {
      invoice_settings: { default_payment_method: pmId },
    });
  } catch {
    // Default payment method is best-effort.
  }

  await User.updateOne(
    { _id: userId },
    {
      $set: {
        stripeCustomerId: customerId,
        stripeDefaultPaymentMethodId: pmId,
      },
    },
  );
};

/**
 * Payment row for a paid booking. `$setOnInsert` + the unique bookingId index
 * make it idempotent: replays and concurrent webhooks never add a second row.
 * `amountPaid` is what Stripe actually collected; it wins over the booking's
 * current co-pay, which can change after the payment link was created.
 */
const upsertPaymentRow = async (
  booking: { _id: unknown; userId?: unknown; passengerCoPay?: number },
  txnNumber: string,
  amountPaid?: number,
) => {
  // An earlier failed attempt has this booking's one row: it becomes the paid one.
  const retried = await Payment.updateOne(
    { bookingId: booking._id as Types.ObjectId, paymentStatus: "failed" },
    {
      $set: {
        price: amountPaid ?? booking.passengerCoPay ?? 0,
        paymentStatus: "paid",
        txnNumber,
      },
      $unset: { failureReason: 1 },
    },
  );
  if (retried?.matchedCount) return;
  await Payment.updateOne(
    { bookingId: booking._id as Types.ObjectId },
    {
      $setOnInsert: {
        bookingId: booking._id,
        // `price` is a legacy field on old bookings (not in IBooking any more)
        price:
          amountPaid ??
          booking.passengerCoPay ??
          (booking as unknown as { price?: number }).price,
        paymentStatus: "paid",
        userId: booking.userId,
        txnNumber,
      },
    },
    { upsert: true },
  );
};

/**
 * QA 23 Dec 2026 (D78-81): a co-pay that could not be collected is listed in
 * Transactions as "failed" with the reason. One row per booking: a retry
 * updates it, a later success turns it into the paid row, and a paid row is
 * never changed back. Never throws.
 */
export const recordFailedPayment = async (params: {
  bookingId: string;
  userId?: unknown;
  amount?: number | null;
  reason?: string;
}) => {
  if (!params.userId) return;
  try {
    await Payment.updateOne(
      { bookingId: new Types.ObjectId(params.bookingId), paymentStatus: { $ne: "paid" } },
      {
        $set: {
          price: params.amount ?? 0,
          paymentStatus: "failed",
          userId: params.userId as Types.ObjectId,
          txnNumber: "not-charged",
          failureReason: params.reason ?? "",
        },
      },
      { upsert: true },
    );
  } catch (error) {
    // The booking already has a paid row (unique bookingId): keep it.
    if ((error as { code?: number })?.code === 11000) return;
    logger.error(`Failed payment row not saved for ${params.bookingId}: ${error}`);
  }
};

/**
 * One plain sentence to every admin (dashboard socket + bell list) when a
 * passenger payment goes through or fails, e.g.
 *   "Payment of $12.50 received from Jane Doe for trip #LOGISS-ABC123 (driver: John Smith)."
 *   "Payment of $12.50 from Jane Doe for trip #LOGISS-ABC123 failed: the card was declined."
 * Never throws.
 */
export const notifyAdminsAboutPayment = async (params: {
  bookingId: string;
  paid: boolean;
  amount?: number | null;
  /** Why it failed (plain words); only for paid: false. */
  reason?: string;
  txnNumber?: string;
}) => {
  try {
    if (!isObjectIdString(params.bookingId)) return;
    const booking = await Booking.findById(params.bookingId)
      .select(`userId driverId serviceDate pickupTime passengerCoPay countyId pickupAddress dropOffAddress`)
      .lean();
    if (!booking) return;
    if (!params.paid) {
      await recordFailedPayment({
        bookingId: params.bookingId,
        userId: booking.userId,
        amount: params.amount ?? booking.passengerCoPay,
        reason: params.reason,
      });
    }
    // QA-14 N-68: the rider is told too (staff hear it from the notice below).
    if (!params.paid) {
      void notify("payment.declined", {
        booking,
        vars: { ...(params.amount != null ? { amount: usd(params.amount) } : {}), reason: params.reason ?? "" },
        dedupeKey: `payment.declined:${params.bookingId}:${Date.now()}`,
      });
    }
    const ctx = await buildTripContext(booking, { amount: params.amount });
    const amount = ctx.amount ? `Payment of ${ctx.amount}` : "Payment";
    const rider = ctx.riderName || "the rider";
    const driver = ctx.driverName ? ` (driver: ${ctx.driverName})` : "";
    const text = params.paid
      ? `${amount} received from ${rider} for trip #${ctx.tripNo}${driver}.`
      : `${amount} from ${rider} for trip #${ctx.tripNo}${driver} failed${params.reason ? `: ${params.reason}` : ""}.`;
    await notifyAllAdmins({
      sender: booking.userId,
      text,
      event: params.paid ? "payment.received" : "payment.failed",
      // One "received" per trip; failures may repeat (each retry is news).
      dedupeKey: params.paid ? `payment.received:${params.bookingId}` : undefined,
      referenceId: params.bookingId,
      data: {
        kind: params.paid ? "payment-paid" : "payment-failed",
        bookingId: params.bookingId,
        amount: params.amount ?? null,
        ...(params.txnNumber ? { txnNumber: params.txnNumber } : {}),
      },
    });
  } catch (error) {
    logger.error(`Admin payment notice failed for ${params.bookingId}: ${error}`);
  }
};

export const finalizePassengerCopay = async (params: {
  bookingId: string;
  txnNumber: string;
  amountPaid?: number;
}) => {
  if (!isObjectIdString(params.bookingId)) return null;
  // The co-pay is now charged when the driver taps "I've Arrived", so the trip
  // is usually still running here: only mark it paid. If the rider is paying
  // late (after drop-off), the trip is closed as "completed" as before.
  let booking = await Booking.findOneAndUpdate(
    { _id: params.bookingId, paymentStatus: { $ne: "paid" } },
    {
      $set: { paymentStatus: "paid" },
      $unset: { stripeCheckoutSessionId: 1 },
    },
    { returnDocument: "after" },
  );
  if (!booking) {
    // Already paid (replayed event, or webhook + saved-card charge racing).
    // A previous attempt may have crashed after marking the booking paid but
    // before writing the Payment row, so make sure the row exists. No
    // notifications here: the first attempt already sent them.
    const alreadyPaid = await Booking.findById(params.bookingId)
      .lean<{ _id: unknown; userId?: unknown; passengerCoPay?: number; paymentStatus?: string }>();
    if (alreadyPaid?.paymentStatus === "paid") {
      await upsertPaymentRow(alreadyPaid, params.txnNumber, params.amountPaid);
    }
    return null;
  }
  if (
    params.amountPaid !== undefined &&
    booking.passengerCoPay !== undefined &&
    Math.round(params.amountPaid * 100) !== Math.round(booking.passengerCoPay * 100)
  ) {
    // Paid an older quote (co-pay changed after the link was made). Keep the
    // payment (money was taken) but leave a trail for finance.
    logger.warn(
      `[copay] booking ${params.bookingId}: paid ${params.amountPaid}, co-pay is ${booking.passengerCoPay}`,
    );
    // QA-14 N-77: finance reviews the difference.
    void notify("payment.discrepancy", {
      booking: booking.toObject(),
      only: ["admin"],
      vars: { details: `paid ${usd(params.amountPaid) || "$0.00"}, but the co-pay is ${usd(booking.passengerCoPay) || "$0.00"}` },
      dedupeKey: `payment.discrepancy:${params.bookingId}:${params.txnNumber}`,
    });
  }
  let completedNow = false;
  if (booking.bookingStatus === "trip-completed") {
    const closed = await Booking.findOneAndUpdate(
      { _id: booking._id, bookingStatus: "trip-completed" },
      { $set: { bookingStatus: "completed" } },
      { returnDocument: "after" },
    );
    completedNow = Boolean(closed);
    booking = closed ?? booking;
  }

  await upsertPaymentRow(booking, params.txnNumber, params.amountPaid);

  // Text with the amount, trip number and rider name; own wording per person.
  const ctx = await buildTripContext(booking.toObject(), {
    amount: params.amountPaid,
  });
  const riderCopy = copayPaidCopy("rider", ctx);

  // Live update for the rider's and driver's apps (paid, maybe completed).
  // Saved in the rider's notification list only: the driver gets no payment
  // notice (only admins, below), just the live status event.
  await emitBookingStatus(booking.toObject(), {
    rider: riderCopy,
    driver: null,
  });

  // Admins see every collected co-pay live (dashboard socket + bell list).
  // Runs once per trip: the update above only matches an unpaid booking.
  await notifyAdminsAboutPayment({
    bookingId: String(booking._id),
    paid: true,
    amount: params.amountPaid,
    txnNumber: params.txnNumber,
  });

  // QA-14 N-67 (rider email; push and the staff notice are above) and the
  // N-73 receipt. Once per trip: only the first finalize gets here.
  const paidVars = params.amountPaid !== undefined ? { amount: usd(params.amountPaid) } : {};
  const trip = booking.toObject();
  void notify("payment.charged", { booking: trip, vars: paidVars });
  void notify("payment.receipt", { booking: trip, vars: paidVars });
  // N-91: paying closed the trip here (not via the booking update), so the
  // rating request is sent from here.
  if (completedNow) {
    void notify("trip.rating_request", { booking: trip, excludeUserIds: [] });
  }

  return booking;
};

export const chargeSavedCard = async (params: {
  bookingId: string;
  amount: number;
  customerId: string;
  paymentMethodId: string;
  userId: string;
}) => {
  const cents = toChargeCents(params.amount);
  if (cents === null) return null;
  try {
    const intent = await stripe.paymentIntents.create(
      {
        amount: cents,
        currency: "usd",
        customer: params.customerId,
        payment_method: params.paymentMethodId,
        off_session: true,
        confirm: true,
        metadata: {
          bookingId: params.bookingId,
          charge: COPAY_CHARGE,
          userId: params.userId,
        },
      },
      // Same booking + card + amount → one charge, even if called twice at
      // once. A different card (after a decline) or a changed co-pay gets a new
      // key; the old `copay-<bookingId>` replayed the decline for 24h.
      {
        idempotencyKey: `copay-${params.bookingId}-${params.paymentMethodId}-${cents}`,
      },
    );

    if (intent.status !== "succeeded") {
      await notifyAdminsAboutPayment({
        bookingId: params.bookingId,
        paid: false,
        amount: params.amount,
        reason:
          intent.status === "requires_action"
            ? "the card needs the rider's confirmation"
            : `the card charge did not complete (${intent.status})`,
      });
      return null;
    }

    const booking = await finalizePassengerCopay({
      bookingId: params.bookingId,
      txnNumber: intent.id,
      amountPaid: cents / 100,
    });
    await saveUserPaymentMethod(
      params.userId,
      params.customerId,
      params.paymentMethodId,
    );
    return booking;
  } catch (error) {
    if (!(error instanceof Stripe.errors.StripeError)) throw error;
    if (error.code === "resource_missing") {
      await User.updateOne(
        { _id: params.userId },
        { $unset: { stripeDefaultPaymentMethodId: 1 } },
      );
    }
    await notifyAdminsAboutPayment({
      bookingId: params.bookingId,
      paid: false,
      amount: params.amount,
      reason:
        error.code === "card_declined"
          ? "the card was declined"
          : error.code === "authentication_required"
            ? "the card needs the rider's confirmation"
            : error.code === "resource_missing"
              ? "the saved card no longer exists"
              : `the card charge failed (${error.code ?? error.type})`,
    });
    return null;
  }
};

export const expireCheckoutSession = async (sessionId?: string) => {
  if (!sessionId) return;
  try {
    await stripe.checkout.sessions.expire(sessionId);
  } catch {
    // Session is already expired, completed, or missing.
  }
};

/** Metadata tag for the one-time "save your card" Checkout (setup mode, no charge). */
export const CARD_SETUP = "card-setup";

/**
 * Checkout in setup mode: the rider enters a card once, nothing is charged.
 * The saved card is later charged off-session by `chargeSavedCard`.
 */
export const createCardSetupCheckoutSession = async (params: {
  customerId: string;
  userId: string;
}) => {
  const metadata = { charge: CARD_SETUP, userId: params.userId };
  return stripe.checkout.sessions.create({
    mode: "setup",
    currency: "usd",
    customer: params.customerId,
    payment_method_types: ["card"],
    client_reference_id: params.userId,
    setup_intent_data: { metadata },
    metadata,
    success_url: `${config.stripe.paymentSuccess}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.stripe.paymentCancel}`,
  });
};

/**
 * Save the card from a completed setup-mode Checkout session.
 * Safe to call more than once (webhook + app polling).
 */
export const saveCardFromSetupSession = async (
  session: Stripe.Checkout.Session,
) => {
  if (session.mode !== "setup" || session.status !== "complete") return false;
  const userId = session.metadata?.userId;
  const setupIntentId = stripeId(session.setup_intent);
  if (!userId || !setupIntentId) return false;
  const intent = await stripe.setupIntents.retrieve(setupIntentId);
  if (intent.status !== "succeeded") return false;

  const before = await User.findById(userId)
    .select("stripeDefaultPaymentMethodId")
    .lean();
  await saveUserPaymentMethod(
    userId,
    stripeId(intent.customer) ?? stripeId(session.customer),
    stripeId(intent.payment_method),
  );
  const after = await User.findById(userId)
    .select("stripeDefaultPaymentMethodId")
    .lean();

  // The webhook and the app's card-status check can both land here for the
  // same card; only tell the rider once, when the saved card really changed.
  if (
    after?.stripeDefaultPaymentMethodId &&
    after.stripeDefaultPaymentMethodId !== before?.stripeDefaultPaymentMethodId
  ) {
    emitToUsers(userId, CARD_SAVED_EVENT, { hasSavedCard: true });
    try {
      await sendNotifications({
        text: "Card added",
        description: "Your payment card was saved successfully.",
        sender: userId,
        receiver: userId,
        screen: "push_notification",
        type: "admin",
      });
    } catch (error) {
      // The card is saved; a failed notification must not undo that.
    }
  }
  return true;
};

/** Socket event: the rider's card was saved. Payload `{ hasSavedCard: true }`. */
export const CARD_SAVED_EVENT = "card:saved";

const copayMetadata = (bookingId: string, userId: string) => ({
  bookingId,
  charge: COPAY_CHARGE,
  userId,
});

export const createCopayCheckoutSession = async (params: {
  bookingId: string;
  amount: number;
  customerId: string;
  userId: string;
}) => {
  const cents = toChargeCents(params.amount);
  if (cents === null) {
    throw new Error(`Invalid co-pay amount: ${params.amount}`);
  }
  const metadata = copayMetadata(params.bookingId, params.userId);
  return stripe.checkout.sessions.create({
    mode: "payment",
    customer: params.customerId,
    client_reference_id: params.bookingId,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: cents,
          product_data: { name: `Trip co-pay ${params.bookingId}` },
        },
      },
    ],
    payment_intent_data: {
      setup_future_usage: "off_session",
      metadata,
    },
    saved_payment_method_options: {
      allow_redisplay_filters: ["always", "limited", "unspecified"],
    },
    metadata,
    success_url: `${config.stripe.paymentSuccess}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.stripe.paymentCancel}`,
  });
};
