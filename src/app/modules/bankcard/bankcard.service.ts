import { JwtPayload } from "jsonwebtoken";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { IBankcard } from "./bankcard.interface";
import { Bankcard } from "./bankcard.model";

/**
 * PCI DSS: the CVV must never be stored (not even encrypted), and the full
 * card number must not be stored without PCI-grade controls. Card payments go
 * through Stripe (payment/setup-card); this record only keeps a display copy:
 * "**** **** **** 4242", expiry, holder name and ZIP.
 */
const maskCardNumber = (value: unknown) => {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? `**** **** **** ${digits.slice(-4)}` : "";
};

const toPublicCard = <T extends Record<string, any> | null>(card: T) => {
  if (!card) return card;
  const { cardCvv: _cvv, ...rest } = card as Record<string, any>;
  return {
    ...rest,
    // Legacy rows may still hold the full number until the cleanup runs.
    cardNumber: maskCardNumber(rest.cardNumber),
  } as unknown as T;
};

const createBankCard = async (user: JwtPayload, payload: IBankcard) => {
  const input = (payload ?? {}) as unknown as Record<string, unknown>;
  const digits = String(input.cardNumber ?? "").replace(/[\s-]/g, "");
  if (!/^\d{12,19}$/.test(digits)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid card number");
  }

  // Known fields only; userId from the token; CVV dropped on purpose.
  const doc = {
    userId: user.id,
    cardNumber: maskCardNumber(digits),
    cardExpirationDate: String(input.cardExpirationDate ?? "").slice(0, 7),
    cardHolderName: String(input.cardHolderName ?? "").trim().slice(0, 100),
    zipCode: Number(input.zipCode),
  };

  const existingBankCard = await Bankcard.findOne({ userId: user.id }).lean();
  if (existingBankCard) {
    const updated = await Bankcard.findByIdAndUpdate(
      existingBankCard._id,
      { $set: doc, $unset: { cardCvv: 1 } },
      { returnDocument: "after", runValidators: true },
    ).lean();
    return toPublicCard(updated);
  }
  const created = await Bankcard.create(doc);
  return toPublicCard(
    typeof (created as any)?.toObject === "function" ? (created as any).toObject() : created,
  );
};

const getBankCard = async (user: JwtPayload) => {
  const card = await Bankcard.findOne({ userId: user.id })
    .select("-cardCvv")
    .lean();
  return toPublicCard(card);
};

export const BankcardServices = {
  createBankCard,
  getBankCard,
};
