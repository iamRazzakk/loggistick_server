import { Request, Response } from "express";
import Stripe from "stripe";
import colors from "colors";
import { logger } from "../shared/logger";
import config from "../config";
import stripe from "../config/stripe";
import { Booking } from "../app/modules/booking";
import { Payment } from "../app/modules/payment";
import { notify } from "../app/modules/notify";
import {
  CARD_SETUP,
  COPAY_CHARGE,
  NOTICE_BOOKING_FIELDS,
  finalizePassengerCopay,
  isObjectIdString,
  notifyAdminsAboutPayment,
  saveCardFromSetupSession,
  saveUserPaymentMethod,
  stripeId,
  usd,
} from "./stripeCopay";

const persistCardFromIntent = async (
  userId: string | undefined,
  customer: unknown,
  paymentMethod: unknown,
) => {
  if (!userId) return;
  await saveUserPaymentMethod(
    userId,
    stripeId(customer),
    stripeId(paymentMethod),
  );
};

/** Stripe amounts are integer cents; null when Stripe did not send one. */
const centsToAmount = (cents: unknown) =>
  typeof cents === "number" && Number.isFinite(cents) ? cents / 100 : undefined;

/** Booking id from metadata, or undefined when it is not a real ObjectId. */
const bookingIdFrom = (metadata: Stripe.Metadata | null | undefined) => {
  const id = metadata?.bookingId;
  if (!id) return undefined;
  if (!isObjectIdString(id)) {
    // Not retryable: a malformed id never becomes valid, so acknowledge it.
    logger.warn(colors.bgYellow.bold(`Stripe event with invalid bookingId "${id}"`));
    return undefined;
  }
  return id;
};

/**
 * The trip a charge / dispute is for: the co-pay metadata, else the Payment
 * row of its PaymentIntent. Null for other Stripe charges.
 */
const tripOfCharge = async (metadata: Stripe.Metadata | null | undefined, paymentIntent: unknown) => {
  let bookingId = metadata?.charge === COPAY_CHARGE ? bookingIdFrom(metadata) : undefined;
  const intentId = stripeId(paymentIntent);
  if (!bookingId && intentId) {
    const row = await Payment.findOne({ txnNumber: intentId }).select("bookingId").lean<{ bookingId?: unknown }>();
    if (row?.bookingId && isObjectIdString(String(row.bookingId))) bookingId = String(row.bookingId);
  }
  if (!bookingId) return null;
  return Booking.findById(bookingId).select(NOTICE_BOOKING_FIELDS).lean();
};

const handleStripeWebhook = async (req: Request, res: Response) => {
  // Extract Stripe signature and webhook secret
  const signature = req.headers["stripe-signature"] as string;
  const webhookSecret = config.stripe.webhookSecret as string;

  let event: Stripe.Event | undefined;

  // Verify the event signature
  try {
    event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
  } catch (error) {
    logger.error(
      colors.bgRed.bold(`Webhook signature verification failed. ${error}`),
    );
  }

  // Check if the event is valid
  if (!event) {
    logger.error(colors.bgRed.bold("Invalid event received!"));
    res.sendStatus(400);
    return;
  }

  const eventType = event?.type;

  try {
    switch (eventType) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        // One-time "save your card" checkout after login (no charge).
        if (session.mode === "setup") {
          if (session.metadata?.charge === CARD_SETUP) {
            await saveCardFromSetupSession(session);
          }
          break;
        }
        const bookingId = bookingIdFrom(session.metadata);
        /**
         * Only a paid Checkout marks paymentStatus "paid".
         * Trip status stays onboard until the driver starts the route.
         * findOneAndUpdate is the lock, so a repeated webhook does not
         * insert a second payment or send a second notification.
         */

        if (session.payment_status !== "paid" || !bookingId) break;

        const paymentIntentId = stripeId(session.payment_intent);
        let paymentMethodId: string | undefined;
        if (paymentIntentId) {
          const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
          paymentMethodId = stripeId(intent.payment_method);
        }

        const booking = await finalizePassengerCopay({
          bookingId,
          txnNumber: String(paymentIntentId ?? session.id),
          amountPaid: centsToAmount(session.amount_total),
        });

        await persistCardFromIntent(
          booking?.userId?.toString() ?? session.metadata?.userId,
          session.customer,
          paymentMethodId,
        );

        break;
      }
      case "payment_intent.succeeded": {
        const intent = event.data.object as Stripe.PaymentIntent;
        if (intent.metadata?.charge !== COPAY_CHARGE) break;
        const bookingId = bookingIdFrom(intent.metadata);
        if (!bookingId) break;

        const booking = await finalizePassengerCopay({
          bookingId,
          txnNumber: intent.id,
          amountPaid: centsToAmount(intent.amount_received ?? intent.amount),
        });

        await persistCardFromIntent(
          booking?.userId?.toString() ?? intent.metadata.userId,
          intent.customer,
          intent.payment_method,
        );
        break;
      }
      // checkout session failed
      case "checkout.session.async_payment_failed": {
        const session = event.data.object as Stripe.Checkout.Session;
        const bookingId = bookingIdFrom(session.metadata);
        if (bookingId) {
          // Never undo a payment that already succeeded another way
          // (saved card charged, or this event arrived late / out of order).
          const result = await Booking.updateOne(
            { _id: bookingId, paymentStatus: { $ne: "paid" } },
            {
              $set: { paymentStatus: "failed" },
              $unset: { stripeCheckoutSessionId: 1 },
            },
          );
          if (result.modifiedCount) {
            await notifyAdminsAboutPayment({
              bookingId,
              paid: false,
              amount:
                typeof session.amount_total === "number"
                  ? session.amount_total / 100
                  : null,
              reason: "the online checkout payment did not go through",
            });
          }
        }
        break;
      }

      // QA-14 N-72: a refund made in Stripe. Only the notice; payment state is
      // not changed here. Deduplicated per charge + refunded total.
      case "charge.refunded": {
        const charge = event.data.object as Stripe.Charge;
        const trip = await tripOfCharge(charge.metadata, charge.payment_intent);
        if (!trip) break;
        void notify("payment.refunded", {
          booking: trip,
          vars: { amount: usd(centsToAmount(charge.amount_refunded)) },
          dedupeKey: `payment.refunded:${charge.id}:${charge.amount_refunded}`,
        });
        break;
      }
      // QA-14 N-76: a dispute / chargeback was opened (finance must act).
      case "charge.dispute.created": {
        const dispute = event.data.object as Stripe.Dispute;
        const trip = await tripOfCharge(dispute.metadata, dispute.payment_intent);
        void notify("payment.dispute", {
          ...(trip ? { booking: trip } : { entityType: "system" as const, entityId: dispute.id }),
          vars: {
            amount: usd(centsToAmount(dispute.amount)),
            reason: dispute.reason ? `Reason: ${String(dispute.reason).replace(/_/g, " ")}.` : "",
            ...(trip ? {} : { tripNo: "unknown" }),
          },
          dedupeKey: `payment.dispute:${dispute.id}`,
        });
        break;
      }

      default:
        logger.warn(colors.bgGreen.bold(`Unhandled event type: ${eventType}`));
    }
  } catch (error) {
    // Every handler above is idempotent, so let Stripe retry (it retries any
    // non-2xx for up to 3 days). Answering 200 here silently lost payments.
    logger.error(colors.bgRed.bold(`Error handling event: ${error}`));
    res.sendStatus(500);
    return;
  }

  res.sendStatus(200);
};

export default handleStripeWebhook;
