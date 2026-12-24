import { StatusCodes } from "http-status-codes";
import stripe from "../../../config/stripe";
import ApiError from "../../../errors/ApiErrors";
import {
  chargeSavedCard,
  createCopayCheckoutSession,
  expireCheckoutSession,
  getOrCreateStripeCustomer,
  notifyAdminsAboutPayment,
} from "../../../helpers/stripeCopay";
import { errorLogger } from "../../../shared/logger";
import { isRiderFullyCovered } from "../funding_sources";
import { User } from "../user";
import { captureCopayHold } from "./booking.copayHold";
import { Booking } from "./booking.model";

const HOLD_UNKNOWN =
  "The co-pay is held on the card but could not be collected right now. Please try again in a few minutes.";

const coPayAmount = (booking: { passengerCoPay?: number; price?: number }) =>
  booking.passengerCoPay ?? booking.price ?? 0;

/**
 * Charge only the passenger co-pay.
 * First trip: Stripe Checkout saves the card on the rider's Stripe Customer.
 * Later trips: charge that card in place. Fall back to Checkout if Stripe needs
 * authentication or the saved card cannot be used.
 */
export const handlePayment = async (id: string) => {
  const existing = await Booking.findById(id).select(
    "price passengerCoPay userId countyId bookingStatus paymentStatus stripeCheckoutSessionId copayHold",
  );
  if (!existing) throw new ApiError(StatusCodes.NOT_FOUND, "Booking not found");
  if (existing.bookingStatus !== "trip-completed") {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Co-pay can be collected only after the passenger is completed the trip",
    );
  }
  if (existing.paymentStatus === "paid") {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Passenger co-pay is already paid",
    );
  }

  const amount = (await isRiderFullyCovered(existing.userId, existing.countyId))
    ? 0
    : coPayAmount(existing);
  if (amount <= 0) {
    // Nothing to collect: close the trip the same way a paid co-pay does.
    existing.paymentStatus = "paid";
    existing.bookingStatus = "completed";
    await existing.save();
    return { booking: existing.toObject(), checkoutUrl: null as string | null };
  }

  const held = await captureCopayHold(id, existing.copayHold, amount);
  if (held === "captured") {
    const paid = await Booking.findById(id);
    return { booking: (paid ?? existing).toObject(), checkoutUrl: null as string | null };
  }
  if (held === "unknown") throw new ApiError(StatusCodes.BAD_GATEWAY, HOLD_UNKNOWN);

  const rider = await User.findById(existing.userId)
    .select(
      "email firstName middleName lastName stripeCustomerId stripeDefaultPaymentMethodId",
    )
    .lean();
  if (!rider?.email)
    throw new ApiError(StatusCodes.NOT_FOUND, "Rider email not found");

  const customerId = await getOrCreateStripeCustomer(rider);
  const userId = String(existing.userId);

  if (rider.stripeDefaultPaymentMethodId) {
    await expireCheckoutSession(existing.stripeCheckoutSessionId);
    existing.stripeCheckoutSessionId = undefined;
    const paid = await chargeSavedCard({
      bookingId: id,
      amount,
      customerId,
      paymentMethodId: rider.stripeDefaultPaymentMethodId,
      userId,
    });
    if (paid) {
      return { booking: paid.toObject(), checkoutUrl: null as string | null };
    }
  }

  if (existing.stripeCheckoutSessionId) {
    try {
      const open = await stripe.checkout.sessions.retrieve(
        existing.stripeCheckoutSessionId,
      );
      if (open.status === "open" && open.url && open.customer) {
        return { booking: existing.toObject(), checkoutUrl: open.url };
      }
    } catch {
      // The old session cannot be reused. A new one is created below.
    }
  }

  const session = await createCopayCheckoutSession({
    bookingId: id,
    amount,
    customerId,
    userId,
  });

  existing.stripeCheckoutSessionId = session.id;
  existing.paymentStatus = "pending";
  await existing.save();

  return { booking: existing.toObject(), checkoutUrl: session.url };
};

/**
 * Collect the passenger co-pay when the driver taps "I've Arrived", or at
 * drop-off when the Funding Source captures after the trip.
 * - 100% free rider or zero co-pay: marked paid, no Stripe call.
 * - Saved card: charged off-session right away.
 * - No card, or the charge fails: payment stays open. The trip goes on, and
 *   the rider can still pay from the app ("Pay now") after drop-off.
 * Never throws: a payment problem must not stop the driver.
 */
export const chargeCopayOnArrival = async (id: string) => {
  try {
    const booking = await Booking.findById(id).select(
      "price passengerCoPay userId countyId paymentStatus stripeCheckoutSessionId copayHold",
    );
    if (!booking || booking.paymentStatus === "paid") return;

    const amount = (await isRiderFullyCovered(booking.userId, booking.countyId))
      ? 0
      : coPayAmount(booking);
    if (amount <= 0) {
      await Booking.updateOne(
        { _id: id, paymentStatus: { $ne: "paid" } },
        { $set: { paymentStatus: "paid" } },
      );
      // At drop-off nothing is left to collect: the trip is finished.
      await Booking.updateOne(
        { _id: id, bookingStatus: "trip-completed", paymentStatus: "paid" },
        { $set: { bookingStatus: "completed" } },
      );
      return;
    }

    const held = await captureCopayHold(id, booking.copayHold, amount);
    if (held === "captured") return;
    if (held === "unknown") {
      await notifyAdminsAboutPayment({ bookingId: id, paid: false, amount, reason: "the card hold could not be collected; check it in Stripe" });
      return;
    }

    const rider = await User.findById(booking.userId)
      .select(
        "email firstName middleName lastName stripeCustomerId stripeDefaultPaymentMethodId",
      )
      .lean();
    if (!rider?.email || !rider.stripeDefaultPaymentMethodId) {
      // Admins hear live that nothing was charged at arrival.
      await notifyAdminsAboutPayment({
        bookingId: id,
        paid: false,
        amount,
        reason: "the rider has no saved card (they can pay in the app after drop-off)",
      });
      return;
    }

    const customerId = await getOrCreateStripeCustomer(rider);
    await expireCheckoutSession(booking.stripeCheckoutSessionId);
    const paid = await chargeSavedCard({
      bookingId: id,
      amount,
      customerId,
      paymentMethodId: rider.stripeDefaultPaymentMethodId,
      userId: String(booking.userId),
    });
    if (!paid) {
      await Booking.updateOne(
        { _id: id, paymentStatus: { $ne: "paid" } },
        {
          $set: { paymentStatus: "failed" },
          $unset: { stripeCheckoutSessionId: 1 },
        },
      );
    }
  } catch (error) {
    errorLogger.error(`Co-pay charge on arrival failed for booking ${id}`, error);
  }
};
