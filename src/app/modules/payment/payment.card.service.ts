import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import stripe from "../../../config/stripe";
import { USER_ROLES } from "../../../enums/user";
import { User } from "../user/user.model";
import { isRiderFullyCovered } from "../funding_sources/fundingCoverage";
import {
  CARD_SETUP,
  createCardSetupCheckoutSession,
  getOrCreateStripeCustomer,
  saveCardFromSetupSession,
} from "../../../helpers/stripeCopay";

/**
 * Riders save a card once after login. Bookings then charge that card
 * off-session (see `handlePayment` / `chargeSavedCard`), so no payment URL is
 * needed at booking time. Drivers and staff never use this.
 */

const loadRider = async (userId: string) => {
  const user = await User.findById(userId)
    .select(
      "role email firstName middleName lastName stripeCustomerId stripeDefaultPaymentMethodId isCoPayExempt",
    )
    .lean();
  if (!user) throw new ApiError(StatusCodes.NOT_FOUND, "User not found");
  if (user.role !== USER_ROLES.USER) {
    throw new ApiError(StatusCodes.FORBIDDEN, "Only riders can save a payment card");
  }
  return user;
};

/** Start a setup-mode Stripe Checkout. The app opens `checkoutUrl` in its WebView. */
const startCardSetup = async (userId: string) => {
  const user = await loadRider(userId);
  const customerId = await getOrCreateStripeCustomer(user);
  const session = await createCardSetupCheckoutSession({ customerId, userId });
  return { checkoutUrl: session.url, sessionId: session.id };
};

/**
 * Whether the rider has a saved card. With `sessionId` it also finishes the
 * setup right away, so the app does not have to wait for the webhook.
 */
const getCardStatus = async (userId: string, sessionId?: string) => {
  if (sessionId) {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.metadata?.charge !== CARD_SETUP || session.metadata?.userId !== userId) {
      throw new ApiError(StatusCodes.FORBIDDEN, "This card setup does not belong to you");
    }
    await saveCardFromSetupSession(session);
  }
  const user = await loadRider(userId);
  // A 100% free rider never pays a co-pay, so the app must not ask for a card.
  // `hasSavedCard` is also true for them, so app builds that only read
  // `hasSavedCard` skip the add-card screen too.
  // Also true when the rider's funding source is 100% free.
  const fullyCovered = await isRiderFullyCovered(userId);
  const cardRequired = !fullyCovered;
  const saved = Boolean(user.stripeDefaultPaymentMethodId);
  return {
    hasSavedCard: saved || !cardRequired,
    cardRequired,
    isCoPayExempt: fullyCovered,
  };
};

export const PaymentCardServices = { startCardSetup, getCardStatus };
