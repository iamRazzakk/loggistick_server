/** Sessions: email/password login, social login and access-token refresh. */
import { StatusCodes } from "http-status-codes";
import bcrypt from "bcrypt";
import { randomUUID } from "crypto";
import config from "../../../config";
import ApiError from "../../../errors/ApiErrors";
import { ILoginData, ISocialLoginData } from "../../../types/auth";
import {
  assignFcmToken,
  AUTH_PROVIDERS,
  dashboardRoleOf,
  holdsRole,
  rolesOf,
  User,
} from "../user";
import { jwtHelpers } from "../../../helpers/jwtHelper";
import { USER_ROLES } from "../../../enums/user";
import {
  resolveDispatcherPermissions,
  setDispatcherRoutes,
} from "../../../helpers/dispatcherRouteCache";
import { pagesOfPermissions } from "../../../util/permissionRouteList";
import { getFirebaseAuth } from "../../../firebase";
import { mfaChallengeFor } from "./auth.mfa.service";
import { redisService } from "../../../redis/redis.service";
import { logger } from "../../../shared/logger";
import { notify } from "../notify";

/** QA-14 N-14: failed password attempts per account within 15 minutes. */
export const FAILED_LOGIN_WINDOW_SECONDS = 15 * 60;
export const FAILED_LOGIN_ALERT_AT = 5;

/**
 * Counts a wrong password for an existing account and, on the 5th failure in
 * 15 minutes, tells the owner and the admins once (per account and hour).
 * Never throws and never logs the password.
 */
export const recordFailedLogin = async (user: {
  _id: { toString(): string };
  firstName?: string;
  lastName?: string;
  email?: string;
}) => {
  try {
    const id = user._id.toString();
    const count = await redisService.incr(`login-fail:${id}`, FAILED_LOGIN_WINDOW_SECONDS);
    if (count !== FAILED_LOGIN_ALERT_AT) return;
    const name = [user.firstName, user.lastName].map((s) => s?.trim()).filter(Boolean).join(" ") || user.email || "";
    const hour = new Date().toISOString().slice(0, 13);
    void notify("account.suspicious_activity", {
      userId: id,
      entityType: "user",
      entityId: id,
      vars: { name, details: `${FAILED_LOGIN_ALERT_AT} failed sign-in attempts` },
      dedupeKey: `account.suspicious_activity:${id}:login:${hour}`,
    });
  } catch (error) {
    logger.warn(`Failed-login counter not updated: ${(error as Error)?.name}`);
  }
};

/**
 * Drivers may sign in once approved, or while the admin has asked them for
 * more information (so they can fix their application in the app). They
 * still can't go on duty or be given trips until approved (driverduty
 * toggle and booking.driverEligibility check that separately).
 */
export const driverMaySignIn = (user: {
  isAdminVerifiedDriver?: boolean;
  applicationStatus?: string;
}) =>
  user.isAdminVerifiedDriver === true ||
  user.applicationStatus === "info_requested";

/** Same answer for "no such user", "wrong password" and "no password set". */
const INVALID_LOGIN = "Invalid email or password!";
/**
 * bcrypt hash of a random string (same cost as real hashes), compared when
 * there is no real hash, so a missing account takes as long as a wrong
 * password (no timing oracle). Built once, on first use.
 */
let dummyHash: Promise<string> | null = null;
const dummyPasswordHash = () =>
  (dummyHash ??= bcrypt.hash(
    randomUUID(),
    Number(config.bcrypt_salt_rounds) || 10,
  ));

//login
export const loginUserFromDB = async (payload: ILoginData) => {
  const { email, password, fcmToken, context } = payload;

  const user = await User.findOne({
    email: String(email ?? "").trim().toLowerCase(),
  }).select("+password");

  // Password first: account state (unverified, banned, pending driver, social
  // only) is only revealed to someone who knows the password.
  const isPasswordMatched = await User.isMatchPassword(
    String(password ?? ""),
    user?.password || (await dummyPasswordHash()),
  );
  if (!user || !user.password || !isPasswordMatched) {
    if (user && user.password) await recordFailedLogin(user);
    throw new ApiError(StatusCodes.BAD_REQUEST, INVALID_LOGIN);
  }

  // Verified check
  if (!user.verified) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Please verify your account first!",
    );
  }
  // QA-18: the role this session acts as. The dashboard asks for the
  // account's dashboard role (a driver may also be a dispatcher); the apps
  // get the main role, as before.
  const sessionRole = context === "dashboard" ? dashboardRoleOf(user) : user.role;
  if (!sessionRole) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "This account has no dashboard access. Use the LOGISS RIDES app.",
    );
  }
  if (sessionRole === USER_ROLES.DRIVER) {
    if (!driverMaySignIn(user)) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Please wait for admin verification!",
      );
    }
  }

  if (user.isBanned) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Your Account is Banned Please Contact Support!",
    );
  }

  // Device push token. Not required: some devices get none at login, and
  // the app sends it later with PATCH /user/fcm-token. The old
  // "test_fcm_token" placeholder is never saved.
  await assignFcmToken(user._id, fcmToken);

  // Phase 3: Super Admins and dispatchers with MFA give a code first (or set
  // MFA up when it is required). No session tokens until then.
  const challenge = mfaChallengeFor(user, sessionRole);
  if (challenge) return challenge;

  return issueSession(user, sessionRole);
};

/** Access + refresh token (and dashboard permissions) for a signed-in user. */
export const issueSession = async (
  user: { _id: { toString(): string }; tokenVersion?: number; role?: string; extraRoles?: string[] },
  sessionRole: string,
) => {
  // QA-17: a role's permissions, or the old page list.
  let staffAccess: { permissions: string[]; accessScope: string[] } | null = null;
  if (sessionRole === USER_ROLES.DISPATCHER) {
    setDispatcherRoutes(user._id.toString());
    const permissions = await resolveDispatcherPermissions(user._id.toString());
    staffAccess = { permissions, accessScope: pagesOfPermissions(permissions) };
  }

  // Access Token
  const accessToken = jwtHelpers.createAccessToken({
    id: user._id.toString(),
    role: sessionRole,
    tokenVersion: user.tokenVersion,
  });

  const refreshToken = jwtHelpers.createRefreshToken(
    user._id.toString(),
    user.tokenVersion,
    sessionRole,
  );

  return {
    role: sessionRole,
    // Every role this email holds (QA-18), e.g. ["DRIVER", "DISPATCHER"].
    roles: rolesOf(user as Parameters<typeof rolesOf>[0]),
    accessToken,
    refreshToken,
    ...(staffAccess ?? {}),
  };
};

const FIREBASE_PROVIDER_MAP: Record<string, AUTH_PROVIDERS> = {
  "google.com": AUTH_PROVIDERS.GOOGLE,
  "apple.com": AUTH_PROVIDERS.APPLE,
  "facebook.com": AUTH_PROVIDERS.FACEBOOK,
};

const SOCIAL_LOGIN_ROLES: string[] = [USER_ROLES.USER, USER_ROLES.DRIVER];

//social login (Firebase ID token)
export const socialLoginFromDB = async (payload: ISocialLoginData) => {
  const { token, fcmToken, role, name, picture } = payload;

  // 1. Verify the Firebase ID token — never trust email/name from the body
  let decoded;
  try {
    decoded = await getFirebaseAuth().verifyIdToken(token);
  } catch (error) {
    throw new ApiError(
      StatusCodes.UNAUTHORIZED,
      "Invalid or expired social login token!",
    );
  }

  const email = decoded.email?.toLowerCase();
  if (!email) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Your social account has no email address!",
    );
  }
  if (decoded.email_verified === false) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Your social account email is not verified!",
    );
  }

  const provider =
    FIREBASE_PROVIDER_MAP[decoded.firebase?.sign_in_provider] ??
    payload.social_type ??
    AUTH_PROVIDERS.GOOGLE;

  // 2. Find existing account (by Firebase UID first, then email) or create one
  let user = await User.findOne({
    $or: [{ socialId: decoded.uid }, { email }],
  });

  if (user) {
    // Linking to an account found by email (not by this Firebase UID) is an
    // account takeover unless the provider vouches for the email. Facebook
    // (and some Apple relays) omit email_verified for unverified addresses.
    const linkedByUid = user.socialId && user.socialId === decoded.uid;
    if (!linkedByUid && decoded.email_verified !== true) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "This email is already registered. Please log in with your password.",
      );
    }
    if (!SOCIAL_LOGIN_ROLES.includes(user.role)) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "Social login is not available for this account!",
      );
    }
    // Link the social account to an existing email/password account
    const update: Record<string, unknown> = {};
    if (!user.socialId) update.socialId = decoded.uid;
    if (!user.verified) update.verified = true;
    if (Object.keys(update).length) {
      await User.updateOne({ _id: user._id }, { $set: update });
      Object.assign(user, update);
    }
  } else {
    const fullName = (decoded.name || name || "").trim();
    const [firstName, ...rest] = fullName ? fullName.split(/\s+/) : [];
    user = await User.create({
      firstName: firstName || email.split("@")[0],
      lastName: rest.join(" ") || undefined,
      email,
      role: (role ?? USER_ROLES.USER) as USER_ROLES,
      authProvider: provider,
      socialId: decoded.uid,
      verified: true,
      ...(decoded.picture || picture
        ? { profile: decoded.picture || picture }
        : {}),
    });
  }

  // 3. Same checks as normal login (device token is optional, see login)
  if (user.role === USER_ROLES.DRIVER && !driverMaySignIn(user)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Please wait for admin verification!",
    );
  }
  if (user.isBanned) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Your Account is Banned Please Contact Support!",
    );
  }

  await assignFcmToken(user._id, fcmToken);

  const accessToken = jwtHelpers.createAccessToken({
    id: user._id.toString(),
    role: user.role,
    tokenVersion: user.tokenVersion,
  });
  const refreshToken = jwtHelpers.createRefreshToken(
    user._id.toString(),
    user.tokenVersion,
  );

  return {
    role: user.role,
    accessToken,
    refreshToken,
  };
};

export const newAccessTokenToUser = async (refreshToken: string) => {
  //  Refresh token
  if (!refreshToken) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Refresh token is required!");
  }

  let decoded;
  try {
    //  Refresh token verify
    decoded = jwtHelpers.verifyRefreshToken(refreshToken);
  } catch (error) {
    throw new ApiError(
      StatusCodes.UNAUTHORIZED,
      "Invalid or expired refresh token!",
    );
  }

  const user = await User.findById(decoded.id);
  if (!user) {
    throw new ApiError(StatusCodes.UNAUTHORIZED, "User not found!");
  }
  if (user.isBanned) {
    throw new ApiError(StatusCodes.UNAUTHORIZED, "Account is suspended");
  }
  // Password changed/reset after this token was issued → reject
  if (!jwtHelpers.isTokenVersionValid(decoded, user.tokenVersion)) {
    throw new ApiError(
      StatusCodes.UNAUTHORIZED,
      "Session expired. Please login again",
    );
  }

  // QA-18: keep the session's role. Tokens from before have none (main role).
  // If that role was taken away, the session ends.
  const role = decoded.r ?? user.role;
  if (!holdsRole(user, role)) {
    throw new ApiError(
      StatusCodes.UNAUTHORIZED,
      "Your access changed. Please sign in again.",
    );
  }

  // New Access Token create
  const newAccessToken = jwtHelpers.createAccessToken({
    id: user._id.toString(),
    role,
    tokenVersion: user.tokenVersion,
  });

  const newRefreshToken = jwtHelpers.createRefreshToken(
    user._id.toString(),
    user.tokenVersion,
    role,
  );

  return {
    accessToken: newAccessToken,
    refreshToken: newRefreshToken,
  };
};
