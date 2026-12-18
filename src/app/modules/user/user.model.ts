import { model, Schema } from "mongoose";
import { USER_ROLES } from "../../../enums/user";
import {
  AUTH_PROVIDERS,
  IDriverData,
  IUser,
  UserModal,
} from "./user.interface";
import bcrypt from "bcrypt";
import ApiError from "../../../errors/ApiErrors";
import { StatusCodes } from "http-status-codes";
import config from "../../../config";

const driverDataSchema = new Schema<IDriverData>(
  {
    driverExperience: {
      type: String,
      enum: ["1-3 years", "4-6 years", "7-10 years", "11-15 years"],
      required: false,
    },
    licenseNumber: {
      type: String,
      required: false,
    },
    licenseClass: {
      type: String,
      enum: ["A", "B", "C"],
      required: false,
    },
    expirationDate: {
      type: Date,
      required: false,
    },
    licenseImage: {
      type: [String],
      required: false,
      validate: {
        validator: (images: string[]) => images.length <= 10,
        message: "A maximum of 10 license images is allowed",
      },
    },
  },
  {
    _id: false,
  },
);

// Social (Google/Apple/Facebook) accounts sign up without these fields.
function isLocalAccount(this: IUser) {
  return !this.authProvider || this.authProvider === AUTH_PROVIDERS.LOCAL;
}

// "+1 (202) 555-0123" -> "+12025550123", "0044 7911 123456" -> "+447911123456".
// Anything that is not a phone-like string is left untouched so `match` rejects it.
function normalizeContactValue(value: unknown) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!/^\+?[\d\s\-().]+$/.test(trimmed)) return trimmed;
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (hasPlus) return `+${digits}`;
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  return digits;
}

const userSchema = new Schema<IUser, UserModal>(
  {
    firstName: {
      type: String,
      required: true,
    },
    middleName: {
      type: String,
      required: false,
    },
    lastName: {
      type: String,
      required: isLocalAccount,
    },
    dateOfBirth: {
      type: Date,
      required: isLocalAccount,
    },
    role: {
      type: String,
      enum: Object.values(USER_ROLES),
      required: true,
    },
    driverData: {
      type: driverDataSchema,
      required: false,
    },
    authorizationID: {
      type: String,
      required: false,
    },
    accessScope: {
      type: [String],
      default: [],
    },
    // QA-17: staff role. When set, its permissions replace accessScope.
    roleId: {
      type: Schema.Types.ObjectId,
      ref: "Role",
      default: null,
    },
    // QA-17 data scope: which Funding Sources' data a staff user sees.
    // Missing or all: true = every Funding Source (see helpers/dataScope).
    dataScope: {
      type: new Schema(
        {
          all: { type: Boolean, default: true },
          payerIds: { type: [{ type: Schema.Types.ObjectId, ref: "Payers" }], default: [] },
          countyIds: { type: [{ type: Schema.Types.ObjectId, ref: "County" }], default: [] },
          includePrivatePay: { type: Boolean, default: false },
        },
        { _id: false },
      ),
      required: false,
    },
    // Phase 3: dashboard MFA (authenticator app). Secrets are encrypted
    // (helpers/totp.ts); recovery codes are SHA-256. Never sent to clients.
    mfa: {
      type: new Schema(
        {
          enabled: { type: Boolean, default: false },
          enabledAt: { type: Date },
          secret: { type: String, select: false },
          pendingSecret: { type: String, select: false },
          recoveryCodes: { type: [String], select: false, default: undefined },
          lastUsedStep: { type: Number, select: false },
        },
        { _id: false },
      ),
      required: false,
    },
    // When the person last set their own password (reset link, invite or
    // change). Lets scripts tell an emailed password from a chosen one.
    passwordChangedAt: { type: Date },
    // QA-18: roles held besides `role`. Today only DISPATCHER: a rider or
    // driver who also works on the dashboard, with the same email.
    extraRoles: {
      type: [{ type: String, enum: [USER_ROLES.DISPATCHER] }],
      default: [],
    },
    isBanned: {
      type: Boolean,
      default: false,
    },
    county: {
      type: Schema.Types.ObjectId,
      ref: "County",
      required: false,
    },
    email: {
      type: String,
      required: [true, "Email is required!"],
      trim: true,
      unique: true,
      lowercase: true,
      match: [
        /^(([^<>()[\]\\.,;:\s@"]+(\.[^<>()[\]\\.,;:\s@"]+)*)|(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/,
        "Please provide a valid email!",
      ],
      index: true,
    },
    contact: {
      type: String,
      required: [isLocalAccount, "Contact is required!"],
      // Accept any country: strip formatting (spaces, dashes, dots, parentheses)
      // and turn a `00` international prefix into `+` before validating E.164.
      set: normalizeContactValue,
      match: [/^\+?[1-9]\d{1,14}$/, "Please provide a valid contact number!"],
    },
    isAdminVerifiedDriver: {
      type: Boolean,
      default: false,
    },
    password: {
      type: String,
      required: [isLocalAccount, "Password is required!"],
      select: 0,
      // Custom message: Mongoose's default one echoes the plain-text password.
      minlength: [8, "Password must be at least 8 characters long."],
    },
    applicationStatus: {
      type: String,
      enum: ["pending", "approved", "rejected", "info_requested"],
      default: "pending",
    },
    // Set by the reviewer; shown to the driver. Cleared on approval.
    rejectionReason: { type: String, trim: true, maxlength: 1000 },
    infoRequestNote: { type: String, trim: true, maxlength: 1000 },
    applicationReviewedAt: { type: Date },
    isOnDuty: {
      type: Boolean,
      default: false,
    },
    lastKnownLocation: {
      lat: { type: Number },
      lng: { type: Number },
      updatedAt: { type: Date },
    },

    trip: {
      type: Number,
      default: 0,
    },
    publicId: {
      type: String,
      required: false,
    },
    location: {
      type: String,
      required: false,
    },
    // Passenger's home — used as the default pickup when booking for them.
    homeAddress: {
      type: new Schema(
        {
          address: { type: String, trim: true },
          // [longitude, latitude], same order as booking pickupLocation.
          coordinates: { type: [Number], default: undefined },
        },
        { _id: false },
      ),
      required: false,
    },
    profile: {
      type: String,
      default: "/image.png",
    },
    verified: {
      type: Boolean,
      default: false,
    },
    // Bumped on password change/reset to invalidate old JWTs
    tokenVersion: {
      type: Number,
      default: 0,
    },
    authProvider: {
      type: String,
      enum: Object.values(AUTH_PROVIDERS),
      default: AUTH_PROVIDERS.LOCAL,
    },
    socialId: {
      type: String,
      required: false,
    },
    fcmToken: {
      type: String,
      required: false,
      default: null,
    },
    // QA-08: every device of the user (newest last). Never returned unless
    // asked for (+fcmTokens): push worker only.
    fcmTokens: {
      type: [String],
      default: undefined,
      select: false,
    },
    isPushNotificationEnabled: {
      type: Boolean,
      required: false,
      default: true,
    },
    // QA-14: per channel and category, e.g. { sms: { reminder: false } }.
    // Missing = on (SMS also needs smsConsent).
    notificationPrefs: {
      type: Schema.Types.Mixed,
      required: false,
      default: undefined,
    },
    // QA-14: consent to text messages (a reply STOP revokes it).
    smsConsent: {
      granted: { type: Boolean, default: false },
      at: { type: Date },
      source: { type: String },
      revokedAt: { type: Date },
    },
    stripeCustomerId: {
      type: String,
      required: false,
    },
    stripeDefaultPaymentMethodId: {
      type: String,
      required: false,
    },
    // 100% free rider: no co-pay and no card needed. Admin/dispatcher only.
    isCoPayExempt: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
    versionKey: false,
    toJSON: {
      virtuals: true,
      // Never send MFA secrets or recovery-code hashes, even when selected.
      transform: (_doc, ret: Record<string, any>) => {
        if (ret.mfa) {
          delete ret.mfa.secret;
          delete ret.mfa.pendingSecret;
          delete ret.mfa.recoveryCodes;
          delete ret.mfa.lastUsedStep;
        }
        return ret;
      },
    },
    toObject: { virtuals: true },
  },
);
// for fast lookup
// userSchema.index({ email: 1 });
// if filtering by role often
// Role lists (riders, dispatchers, drivers) sorted newest first: served from
// the index with no in-memory SORT. Also covers every { role } lookup (prefix).
userSchema.index({ role: 1, createdAt: -1, _id: 1 });
// Approved-driver list (GET /applications/drivers): equality fields first, then
// the default sort, so the page is read straight from the index.
userSchema.index({
  role: 1,
  applicationStatus: 1,
  isAdminVerifiedDriver: 1,
  createdAt: -1,
  _id: 1,
});
userSchema.index({ stripeCustomerId: 1 }, { unique: true, sparse: true });
userSchema.index({ socialId: 1 }, { sparse: true });
// assignFcmToken() runs updateMany({ fcmToken }) on every login and every
// PATCH /user/fcm-token: without this it is a full collection scan.
userSchema.index({ fcmToken: 1 }, { sparse: true });
userSchema.index({ fcmTokens: 1 }, { sparse: true });
//exist user check
userSchema.statics.isExistUserById = async (id: string) => {
  const isExist = await User.findById(id);
  return isExist;
};

userSchema.statics.isExistUserByEmail = async (email: string) => {
  const isExist = await User.findOne({ email });
  return isExist;
};

//is match password
userSchema.statics.isMatchPassword = async (
  password: string,
  hashPassword: string,
): Promise<boolean> => {
  return await bcrypt.compare(password, hashPassword);
};

//check user
userSchema.pre("save", async function () {
  //check user (new accounts / email changes only; an existing user saving
  // itself would otherwise find its own email and fail)
  if (this.isNew || this.isModified("email")) {
    const isExist = await User.findOne({ email: this.email, _id: { $ne: this._id } });
    if (isExist) {
      throw new ApiError(StatusCodes.BAD_REQUEST, "Email already exist!");
    }
  }

  //password hash (social accounts have no password). Only when it changed:
  // re-saving a loaded user must not hash the hash again.
  if (this.password && this.isModified("password")) {
    this.password = await bcrypt.hash(
      this.password,
      Number(config.bcrypt_salt_rounds),
    );
  }
});
export const User = model<IUser, UserModal>("User", userSchema);
