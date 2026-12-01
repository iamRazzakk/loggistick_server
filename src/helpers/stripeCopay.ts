import Stripe from "stripe";
import { Types } from "mongoose";
import stripe from "../config/stripe";
import config from "../config";
import { User } from "../app/modules/user/user.model";
import { Booking } from "../app/modules/booking/booking.model";
import { Payment } from "../app/modules/payment/payment.model";
import {
  emitToUsers,
  sendNotifications,
  sendPushNotification,
} from "./notificationsHelper";
import { USER_ROLES } from "../enums/user";
import { emitBookingStatus } from "../app/modules/booking/booking.events";

export const COPAY_CHARGE = "passenger-copay";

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

export const finalizePassengerCopay = async (params: {
  bookingId: string;
  txnNumber: string;
}) => {
  // The co-pay is now charged when the driver taps "I've Arrived", so the trip
  // is usually still running here: only mark it paid. If the rider is paying
  // late (after drop-off), the trip is closed as "completed" as before.
  let booking = await Booking.findOneAndUpdate(
    { _id: params.bookingId, paymentStatus: { $ne: "paid" } },
    {
      $set: { paymentStatus: "paid" },
      $unset: { stripeCheckoutSessionId: 1 },
    },
    { new: true },
  );
  if (!booking) return null;
  if (booking.bookingStatus === "trip-completed") {
    booking =
      (await Booking.findOneAndUpdate(
        { _id: booking._id, bookingStatus: "trip-completed" },
        { $set: { bookingStatus: "completed" } },
        { new: true },
      )) ?? booking;
  }

  await Payment.updateOne(
    { bookingId: booking._id },
    {
      $setOnInsert: {
        bookingId: booking._id,
        // `price` is a legacy field on old bookings (not in IBooking any more)
        price:
          booking.passengerCoPay ??
          (booking as unknown as { price?: number }).price,
        paymentStatus: "paid",
        userId: booking.userId,
        txnNumber: params.txnNumber,
      },
    },
    { upsert: true },
  );

  // Live update for the rider's and driver's apps (paid, maybe completed).
  emitBookingStatus(booking.toObject(), {
    title: "Co-pay paid",
    body: "Your trip co-pay has been paid.",
  });

  const admin = await User.find({ role: USER_ROLES.SUPER_ADMIN })
    .select("_id")
    .lean();

  const recipients = [booking.userId, booking.driverId]
    .map((value) => value?.toString())
    .filter((value): value is string => Boolean(value));

  await Promise.all([
    sendPushNotification({
      userIds: recipients,
      title: "Co-pay paid",
      body: "Your trip co-pay has been paid.",
      data: { screen: "booking", referenceId: String(booking._id) },
    }),
    sendNotifications({
      text: "Co-pay paid",
      description: "Your trip co-pay has been paid.",
      sender: admin?.[0]?._id,
      receiver: booking.userId,
      referenceId: String(booking._id),
      screen: "booking",
      type: "admin",
    }),
  ]);

  return booking;
};

export const chargeSavedCard = async (params: {
  bookingId: string;
  amount: number;
  customerId: string;
  paymentMethodId: string;
  userId: string;
}) => {
  try {
    const intent = await stripe.paymentIntents.create(
      {
        amount: Math.round(params.amount * 100),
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
      { idempotencyKey: `copay-${params.bookingId}` },
    );

    if (intent.status !== "succeeded") return null;

    const booking = await finalizePassengerCopay({
      bookingId: params.bookingId,
      txnNumber: intent.id,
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
          unit_amount: Math.round(params.amount * 100),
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
