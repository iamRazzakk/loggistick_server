import { Model, Types } from "mongoose";

export type IBankcard = {
  userId: Types.ObjectId;
  cardNumber: string;
  cardExpirationDate: string;
  /** Legacy only — never stored (PCI DSS). */
  cardCvv?: string;
  cardHolderName: string;
  zipCode: number;
};

export type BankcardModel = Model<IBankcard>;
