import { Schema, Types, model } from "mongoose";

export const AUTHORIZATION_STATUSES = ["active", "used", "revoked"] as const;
export type AuthorizationStatus = (typeof AUTHORIZATION_STATUSES)[number];

/**
 * One authorization ID issued under a funding source. Kept in its own
 * collection (not an array on FundingSources) so a source can hold thousands
 * of IDs and each one can be claimed atomically by a single rider.
 */
export type IFundingAuthorization = {
  fundingSourceId: Types.ObjectId;
  /** Normalized: trimmed and upper-cased. */
  code: string;
  status: AuthorizationStatus;
  assignedUserId?: Types.ObjectId | null;
  usedAt?: Date | null;
  expiresAt?: Date | null;
  note?: string;
  createdBy?: Types.ObjectId | null;
};

const fundingAuthorizationSchema = new Schema<IFundingAuthorization>(
  {
    fundingSourceId: {
      type: Schema.Types.ObjectId,
      ref: "FundingSources",
      required: true,
    },
    code: { type: String, required: true, trim: true, uppercase: true },
    status: {
      type: String,
      enum: AUTHORIZATION_STATUSES,
      default: "active",
    },
    assignedUserId: { type: Schema.Types.ObjectId, ref: "User", default: null },
    usedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    note: { type: String, trim: true, maxlength: 500 },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true },
);

// One code per funding source; also the lookup index for signup.
fundingAuthorizationSchema.index({ fundingSourceId: 1, code: 1 }, { unique: true });
fundingAuthorizationSchema.index({ fundingSourceId: 1, status: 1, createdAt: -1 });
fundingAuthorizationSchema.index({ assignedUserId: 1 });

export const FundingAuthorization = model<IFundingAuthorization>(
  "FundingAuthorization",
  fundingAuthorizationSchema,
);
