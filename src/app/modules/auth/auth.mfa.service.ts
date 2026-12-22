/**
 * Phase 3: MFA for dashboard staff (Super Admin, dispatchers and custom
 * roles). An authenticator app code (TOTP) after the password, or a one-time
 * recovery code. Riders and drivers in the apps are not affected.
 *
 * Login: password OK → { mfaRequired, mfaToken } → POST /auth/mfa/verify with
 * the code → session tokens. With MFA_REQUIRED=true, staff without MFA get
 * { mfaSetupRequired, mfaToken } and set it up before the session starts.
 *
 * Secrets, codes and tokens are never logged; system log entries say only
 * what happened (enabled, disabled, reset, recovery codes renewed).
 */
import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import config from "../../../config";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { jwtHelpers, MfaTokenPurpose } from "../../../helpers/jwtHelper";
import {
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  otpauthUrl,
  verifyTotp,
} from "../../../helpers/totp";
import { User, holdsRole } from "../user";
import { SystemLogServices } from "../systemLog";
import { issueSession } from "./auth.session.service";
import { notify } from "../notify";

/** Session roles that need MFA (the dashboard ones). */
export const MFA_ROLES: string[] = [USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER];
export const isMfaRole = (role?: string) => MFA_ROLES.includes(String(role ?? ""));

const MFA_SECRET_FIELDS = "+mfa.secret +mfa.pendingSecret +mfa.recoveryCodes +mfa.lastUsedStep";
const INVALID_CODE = "The code is not correct. Try the newest code in your authenticator app.";

type MfaUser = {
  _id: { toString(): string };
  email?: string;
  firstName?: string;
  lastName?: string;
  role?: string;
  extraRoles?: string[];
  tokenVersion?: number;
  isBanned?: boolean;
  mfa?: {
    enabled?: boolean;
    enabledAt?: Date;
    secret?: string;
    pendingSecret?: string;
    recoveryCodes?: string[];
    lastUsedStep?: number;
  };
};

/**
 * What login answers instead of session tokens, or null when no code is
 * needed (app roles, or staff without MFA while it isn't required).
 */
export const mfaChallengeFor = (user: MfaUser, sessionRole: string) => {
  if (!isMfaRole(sessionRole)) return null;
  const tokenFor = (purpose: MfaTokenPurpose) =>
    jwtHelpers.createMfaToken({
      id: user._id.toString(),
      role: sessionRole,
      tokenVersion: user.tokenVersion,
      purpose,
    });
  if (user.mfa?.enabled) {
    return { role: sessionRole, mfaRequired: true as const, mfaToken: tokenFor("login") };
  }
  if (config.mfa.required) {
    return { role: sessionRole, mfaSetupRequired: true as const, mfaToken: tokenFor("setup") };
  }
  return null;
};

/** The user an MFA token stands for; 401 when it is expired, reused after a password change, etc. */
const userFromMfaToken = async (token: unknown, purpose: MfaTokenPurpose) => {
  let decoded: JwtPayload;
  try {
    decoded = jwtHelpers.verifyMfaToken(String(token ?? ""), purpose);
  } catch {
    throw new ApiError(StatusCodes.UNAUTHORIZED, "This sign-in has expired. Please sign in again.");
  }
  const user = await User.findById(decoded.id).select(`role extraRoles tokenVersion isBanned email firstName lastName mfa ${MFA_SECRET_FIELDS}`);
  if (
    !user ||
    user.isBanned ||
    !jwtHelpers.isTokenVersionValid(decoded, user.tokenVersion) ||
    !holdsRole(user, decoded.role)
  ) {
    throw new ApiError(StatusCodes.UNAUTHORIZED, "This sign-in has expired. Please sign in again.");
  }
  return { user, role: String(decoded.role) };
};

/**
 * Checks a code against an enabled MFA: authenticator code (not reused) or
 * a recovery code (used up). Saves the used step / remaining codes.
 */
const consumeCode = async (user: MfaUser & { _id: unknown }, code: unknown) => {
  const mfa = user.mfa;
  if (!mfa?.enabled || !mfa.secret) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "MFA is not set up for this account.");
  }
  const step = verifyTotp(decryptSecret(mfa.secret), code, { lastUsedStep: mfa.lastUsedStep });
  if (step != null) {
    // Conditional write: two requests with the same code can't both pass.
    const saved = await User.updateOne(
      {
        _id: user._id,
        $or: [{ "mfa.lastUsedStep": { $exists: false } }, { "mfa.lastUsedStep": { $lt: step } }],
      },
      { $set: { "mfa.lastUsedStep": step } },
    );
    if (saved.modifiedCount === 1) return "totp" as const;
    throw new ApiError(StatusCodes.UNAUTHORIZED, INVALID_CODE);
  }
  const hash = hashRecoveryCode(code);
  if ((mfa.recoveryCodes ?? []).includes(hash)) {
    const saved = await User.updateOne(
      { _id: user._id, "mfa.recoveryCodes": hash },
      { $pull: { "mfa.recoveryCodes": hash } },
    );
    if (saved.modifiedCount === 1) return "recovery" as const;
  }
  throw new ApiError(StatusCodes.UNAUTHORIZED, INVALID_CODE);
};

/** System log entry (an UPDATE needs a change to be stored). */
const logMfa = (
  actor: { id: string; role: string; email?: string },
  targetId: string,
  description: string,
  change: { field: string; before: unknown; after: unknown },
) =>
  SystemLogServices.createSystemLogIntoDB({
    actor: actor as JwtPayload,
    action: "UPDATE",
    module: "users",
    entityType: "User",
    entityId: targetId,
    description,
    changes: [change],
  });

/** Second login step: the code, then the session. */
export const verifyMfaLogin = async (mfaToken: unknown, code: unknown) => {
  const { user, role } = await userFromMfaToken(mfaToken, "login");
  const used = await consumeCode(user, code);
  const session = await issueSession(user, role);
  const left = used === "recovery" ? Math.max(0, (user.mfa?.recoveryCodes?.length ?? 1) - 1) : undefined;
  if (used === "recovery") {
    await logMfa({ id: user._id.toString(), role, email: user.email }, user._id.toString(), `Signed in with a recovery code (${left} left)`, {
      field: "mfa.recoveryCodesLeft",
      before: (left ?? 0) + 1,
      after: left,
    });
    // QA-14 N-14: the owner and admins hear that a recovery code was used.
    const id = user._id.toString();
    void notify("account.suspicious_activity", {
      userId: id,
      entityType: "user",
      entityId: id,
      vars: { name: [user.firstName, user.lastName].filter(Boolean).join(" ") || user.email || "", details: "a recovery code was used to sign in" },
      dedupeKey: `account.suspicious_activity:${id}:recovery:${Date.now()}`,
    });
  }
  return { ...session, ...(left != null ? { recoveryCodesLeft: left } : {}) };
};

/**
 * Who is setting up MFA: the signed-in user, or (MFA_REQUIRED) the person in
 * the middle of login with a setup token.
 */
const setupSubject = async (actor: JwtPayload | undefined, mfaToken: unknown) => {
  if (mfaToken) return userFromMfaToken(mfaToken, "setup");
  if (!actor?.id || !isMfaRole(actor.role)) {
    throw new ApiError(StatusCodes.FORBIDDEN, "MFA is for dashboard accounts.");
  }
  const user = await User.findById(actor.id).select(`role extraRoles tokenVersion isBanned email mfa ${MFA_SECRET_FIELDS}`);
  if (!user) throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");
  return { user, role: String(actor.role) };
};

/** Step 1 of setup: a new secret for the authenticator app (not active yet). */
export const startMfaSetup = async (actor: JwtPayload | undefined, mfaToken?: unknown) => {
  const { user } = await setupSubject(actor, mfaToken);
  if (user.mfa?.enabled) {
    throw new ApiError(StatusCodes.CONFLICT, "MFA is already on. Turn it off first to use a new device.");
  }
  const secret = generateTotpSecret();
  await User.updateOne({ _id: user._id }, { $set: { "mfa.pendingSecret": encryptSecret(secret) } });
  return {
    secret,
    otpauthUrl: otpauthUrl(secret, user.email ?? user._id.toString()),
  };
};

/**
 * Step 2 of setup: the first code from the app turns MFA on. Returns the
 * recovery codes (shown once). At login (setup token) the session starts too.
 */
export const confirmMfaSetup = async (actor: JwtPayload | undefined, code: unknown, mfaToken?: unknown) => {
  const { user, role } = await setupSubject(actor, mfaToken);
  if (user.mfa?.enabled) throw new ApiError(StatusCodes.CONFLICT, "MFA is already on.");
  const pending = user.mfa?.pendingSecret;
  if (!pending) throw new ApiError(StatusCodes.BAD_REQUEST, "Start the MFA setup first.");
  const secret = decryptSecret(pending);
  const step = verifyTotp(secret, code);
  if (step == null) throw new ApiError(StatusCodes.UNAUTHORIZED, INVALID_CODE);

  const recoveryCodes = generateRecoveryCodes();
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        "mfa.enabled": true,
        "mfa.enabledAt": new Date(),
        "mfa.secret": pending,
        "mfa.lastUsedStep": step,
        "mfa.recoveryCodes": recoveryCodes.map(hashRecoveryCode),
      },
      $unset: { "mfa.pendingSecret": "" },
    },
  );
  await logMfa({ id: user._id.toString(), role, email: user.email }, user._id.toString(), "MFA turned on (authenticator app)", {
    field: "mfa.enabled",
    before: false,
    after: true,
  });
  const session = mfaToken ? await issueSession(user, role) : undefined;
  return { recoveryCodes, ...(session ?? {}) };
};

/** Turn MFA off: needs a current code. Not allowed while MFA is required. */
export const disableMfa = async (actor: JwtPayload, code: unknown) => {
  if (config.mfa.required) {
    throw new ApiError(StatusCodes.FORBIDDEN, "MFA is required for dashboard accounts and can't be turned off.");
  }
  const { user, role } = await setupSubject(actor, undefined);
  await consumeCode(user, code);
  await User.updateOne({ _id: user._id }, { $unset: { mfa: "" } });
  await logMfa({ id: user._id.toString(), role, email: user.email }, user._id.toString(), "MFA turned off", {
    field: "mfa.enabled",
    before: true,
    after: false,
  });
  return { enabled: false };
};

/** New recovery codes (the old ones stop working). Needs a current code. */
export const renewRecoveryCodes = async (actor: JwtPayload, code: unknown) => {
  const { user, role } = await setupSubject(actor, undefined);
  await consumeCode(user, code);
  const recoveryCodes = generateRecoveryCodes();
  await User.updateOne({ _id: user._id }, { $set: { "mfa.recoveryCodes": recoveryCodes.map(hashRecoveryCode) } });
  await logMfa({ id: user._id.toString(), role, email: user.email }, user._id.toString(), "MFA recovery codes renewed", {
    field: "mfa.recoveryCodes",
    before: "old codes",
    after: "new codes",
  });
  return { recoveryCodes };
};

export const getMfaStatus = async (actor: JwtPayload) => {
  const user = await User.findById(actor.id).select("mfa.enabled mfa.enabledAt +mfa.recoveryCodes").lean<MfaUser>();
  return {
    enabled: Boolean(user?.mfa?.enabled),
    enabledAt: user?.mfa?.enabledAt ?? null,
    recoveryCodesLeft: user?.mfa?.enabled ? user.mfa.recoveryCodes?.length ?? 0 : 0,
    required: config.mfa.required && isMfaRole(actor.role),
  };
};

/**
 * Super Admin: clear someone's MFA (lost phone and recovery codes). Their
 * sessions end; with MFA_REQUIRED they set it up again at the next login.
 */
export const resetUserMfa = async (actor: JwtPayload, userId: string) => {
  if (actor.role !== USER_ROLES.SUPER_ADMIN) {
    throw new ApiError(StatusCodes.FORBIDDEN, "Only a Super Admin can reset MFA.");
  }
  if (String(actor.id) === String(userId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Use your own security settings to change your MFA.");
  }
  const user = await User.findById(userId).select("email mfa");
  if (!user) throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");
  const wasOn = Boolean(user.mfa?.enabled);
  await User.updateOne({ _id: user._id }, { $unset: { mfa: "" }, $inc: { tokenVersion: 1 } });
  await logMfa(
    { id: String(actor.id), role: String(actor.role), email: actor.email },
    String(user._id),
    `MFA reset for ${user.email} (${wasOn ? "was on" : "was not set up"}); their sessions were ended`,
    { field: "mfa.enabled", before: wasOn, after: false },
  );
  return { reset: true };
};
