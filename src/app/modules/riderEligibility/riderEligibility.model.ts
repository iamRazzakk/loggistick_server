import { Schema, model, Model, Types } from "mongoose";

export const ELIGIBILITY_STATUSES = [
  "active",
  "suspended",
  "revoked",
  "expired",
] as const;
export type EligibilityStatus = (typeof ELIGIBILITY_STATUSES)[number];

export type EligibilityHistoryEntry = {
  at: Date;
  by?: Types.ObjectId | null;
  action: string;
  from?: string;
  to?: string;
  reason?: string;
};

/**
 * One approved passenger of one Funding Source (County contract), from the
 * referral list the Funding Source sends. The Authorization ID is unique per
 * Funding Source. `linkedUserId` is the rider account that claimed it.
 */
export interface IRiderEligibility {
  countyId: Types.ObjectId;
  authorizationId: string;
  /** Upper-case, no spaces: the lookup key. */
  authorizationKey: string;
  firstName?: string;
  lastName: string;
  /** YYYY-MM-DD */
  dateOfBirth?: string;
  phone?: string;
  email?: string;
  address?: string;
  status: EligibilityStatus;
  /** YYYY-MM-DD; after validTo the record counts as expired. */
  validFrom?: string;
  validTo?: string;
  notes?: string;
  linkedUserId?: Types.ObjectId | null;
  linkedAt?: Date | null;
  source: "import" | "manual";
  history: EligibilityHistoryEntry[];
  createdBy?: Types.ObjectId | null;
  updatedBy?: Types.ObjectId | null;
}

export type RiderEligibilityModel = Model<IRiderEligibility>;

const historySchema = new Schema<EligibilityHistoryEntry>(
  {
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, ref: "User", default: null },
    action: { type: String, required: true },
    from: { type: String },
    to: { type: String },
    reason: { type: String, maxlength: 500 },
  },
  { _id: false },
);

const riderEligibilitySchema = new Schema<IRiderEligibility, RiderEligibilityModel>(
  {
    countyId: { type: Schema.Types.ObjectId, ref: "County", required: true },
    authorizationId: { type: String, required: true, trim: true, maxlength: 100 },
    authorizationKey: { type: String, required: true, maxlength: 100 },
    firstName: { type: String, trim: true, maxlength: 100 },
    lastName: { type: String, required: true, trim: true, maxlength: 100 },
    dateOfBirth: { type: String },
    phone: { type: String, trim: true, maxlength: 40 },
    email: { type: String, trim: true, lowercase: true, maxlength: 200 },
    address: { type: String, trim: true, maxlength: 300 },
    status: {
      type: String,
      enum: ELIGIBILITY_STATUSES,
      required: true,
      default: "active",
    },
    validFrom: { type: String },
    validTo: { type: String },
    notes: { type: String, maxlength: 1000 },
    linkedUserId: { type: Schema.Types.ObjectId, ref: "User", default: null },
    linkedAt: { type: Date, default: null },
    source: { type: String, enum: ["import", "manual"], default: "manual" },
    history: { type: [historySchema], default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true, versionKey: false },
);

// One record per Funding Source + Authorization ID (re-import updates it).
riderEligibilitySchema.index({ countyId: 1, authorizationKey: 1 }, { unique: true });
riderEligibilitySchema.index({ linkedUserId: 1 });
riderEligibilitySchema.index({ countyId: 1, status: 1, lastName: 1 });

export const RiderEligibility = model<IRiderEligibility, RiderEligibilityModel>(
  "RiderEligibility",
  riderEligibilitySchema,
);
