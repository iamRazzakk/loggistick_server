import { Model, Types } from "mongoose";
import { USER_ROLES } from "../../../enums/user";
// Stripe account related sub-document
export interface IDriverData {
  driverExperience: "1-3 years" | "4-6 years" | "7-10 years" | "11-15 years";
  licenseNumber: string;
  licenseClass: "A" | "B" | "C";
  expirationDate: Date;
  licenseImage: string[];
}
export enum AUTH_PROVIDERS {
  LOCAL = "local",
  GOOGLE = "google",
  APPLE = "apple",
  FACEBOOK = "facebook",
}

// Main User interface
export type IUser = {
  publicId: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  dateOfBirth: Date;
  contact: string;
  email: string;
  applicationStatus: "pending" | "approved" | "rejected" | "info_requested";
  /** Why the application was rejected (shown to the driver). */
  rejectionReason?: string;
  /** What the reviewer asked the driver to add or fix. */
  infoRequestNote?: string;
  applicationReviewedAt?: Date;
  // driver related fields
  driverData?: IDriverData;
  role: USER_ROLES;
  county?: Types.ObjectId;
  authorizationID?: string;
  accessScope?: string[];
  /** QA-17: staff role; its permissions replace accessScope. */
  roleId?: Types.ObjectId | null;
  /** QA-17: Funding Sources whose data a staff user sees (missing = all). */
  dataScope?: {
    all?: boolean;
    payerIds?: Types.ObjectId[];
    countyIds?: Types.ObjectId[];
    includePrivatePay?: boolean;
  };
  /** QA-18: roles held besides `role` (e.g. a driver with dashboard access). */
  extraRoles?: USER_ROLES[];

  password: string;
  location: string;
  homeAddress?: { address?: string; coordinates?: [number, number] };
  profile: string;
  verified: boolean;
  authProvider?: AUTH_PROVIDERS;
  tokenVersion?: number;
  mfa?: {
    enabled?: boolean;
    enabledAt?: Date;
    secret?: string;
    pendingSecret?: string;
    recoveryCodes?: string[];
    lastUsedStep?: number;
  };
  passwordChangedAt?: Date;
  /** Firebase UID for social accounts. */
  socialId?: string;
  isBanned: boolean;
  isOnDuty?: boolean;
  isAdminVerifiedDriver?: boolean;
  lastKnownLocation?: {
    lat: number;
    lng: number;
    updatedAt: Date;
  };
  trip: number;
  fcmToken?: string | null;
  /** All devices (QA-08); select: false. */
  fcmTokens?: string[];
  // need to add new field for push notification will send or not for this user
  isPushNotificationEnabled?: boolean;
  /** QA-14: channel -> category -> on/off (missing = on). */
  notificationPrefs?: Partial<Record<"push" | "email" | "sms", Record<string, boolean>>>;
  /** QA-14: consent to text messages. */
  smsConsent?: { granted?: boolean; at?: Date; source?: string; revokedAt?: Date };
  /** Stripe Customer reused for saved cards after the first co-pay. */
  stripeCustomerId?: string;
  /** Default card on the Stripe Customer, charged on later trips. */
  stripeDefaultPaymentMethodId?: string;
  /**
   * Rider rides fully free (100% covered). No passenger co-pay is charged and
   * no saved card is required at login. Set by admin/dispatcher only.
   */
  isCoPayExempt?: boolean;
};

export type UserModal = {
  isExistUserById(id: string): any;
  isExistUserByEmail(email: string): any;
  isMatchPassword(password: string, hashPassword: string): boolean;
} & Model<IUser>;
