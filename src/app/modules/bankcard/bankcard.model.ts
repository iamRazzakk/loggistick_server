import { Schema, model } from "mongoose";
import { IBankcard, BankcardModel } from "./bankcard.interface";

const bankcardSchema = new Schema<IBankcard, BankcardModel>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    cardNumber: {
      type: String,
      required: true,
    },
    cardExpirationDate: {
      type: String,
      required: true,
    },
    // Never written any more (PCI DSS forbids storing the CVV). Kept only so
    // legacy rows can be $unset; hidden from every query.
    cardCvv: {
      type: String,
      required: false,
      select: false,
    },
    cardHolderName: {
      type: String,
      required: true,
    },
    zipCode: {
      type: Number,
      required: true,
    },
  },
  {
    timestamps: true,
  },
);

bankcardSchema.index({ userId: 1 });

export const Bankcard =model<IBankcard, BankcardModel>(
  "Bankcard",
  bankcardSchema,
);
