/** Password reset (forgot / reset) and password change. */
import bcrypt from "bcrypt";
import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import config from "../../../config";
import ApiError from "../../../errors/ApiErrors";
import { emailHelper } from "../../../helpers/emailHelper";
import { emailTemplate } from "../../../shared/emailTemplate";
import { IAuthResetPassword, IChangePassword } from "../../../types/auth";
import { ResetToken } from "../resetToken";
import { User, markInvitesAccepted } from "../user";
import { notify } from "../notify";
import { hashResetToken, newOtp, readResetToken, saveOtp } from "./auth.otp";

//forget password
export const forgetPasswordToDB = async (email: string) => {
  const isExistUser = await User.isExistUserByEmail(
    String(email ?? "").trim().toLowerCase(),
  );
  if (!isExistUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }

  //send mail
  const otp = newOtp();
  const value = {
    otp,
    email: isExistUser.email,
  };

  const forgetPassword = emailTemplate.resetPassword(value);
  emailHelper.sendEmail(forgetPassword);

  // 3 minutes (redis EX is in seconds; this used to be 3 * 60000 = 50 hours).
  await saveOtp(isExistUser.email.toString(), otp);
};

//forget password
export const resetPasswordToDB = async (
  token: string,
  payload: IAuthResetPassword,
) => {
  const { newPassword, confirmPassword } = payload;

  //check password (before the token is spent, so a typo doesn't burn it)
  if (newPassword !== confirmPassword) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "New password and Confirm password doesn't match!",
    );
  }

  // Single use: find-and-delete in one step, so the same token can't reset
  // twice (or race two resets). Only the SHA-256 is stored.
  const raw = readResetToken(token);
  const isExistToken = raw
    ? await ResetToken.findOneAndDelete({
        token: hashResetToken(raw),
        expireAt: { $gt: new Date() },
      })
    : null;
  if (!isExistToken) {
    throw new ApiError(
      StatusCodes.UNAUTHORIZED,
      "Invalid or expired reset token. Please request a new code.",
    );
  }
  await ResetToken.deleteMany({ user: isExistToken.user });

  //user permission check
  const isExistUser = await User.findById(isExistToken.user).lean();

  if (!isExistUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }

  const hashPassword = await bcrypt.hash(
    newPassword,
    Number(config.bcrypt_salt_rounds),
  );

  const updateData = {
    password: hashPassword,
    authentication: {
      isResetPassword: false,
    },
    passwordChangedAt: new Date(),
    // log out every existing session
    $inc: { tokenVersion: 1 },
  };

  await User.findOneAndUpdate({ _id: isExistToken.user }, updateData, {
    returnDocument: "after",
  });
  // Phase 3: an open invitation link of this account was used.
  await markInvitesAccepted(isExistToken.user);
  // QA-14 N-10: tell the account owner (security notice).
  void notify("account.password_changed", {
    userId: isExistToken.user,
    entityType: "user",
    entityId: isExistToken.user,
    dedupeKey: `account.password_changed:${String(isExistToken.user)}:${Date.now()}`,
  });
};

export const changePasswordToDB = async (
  user: JwtPayload,
  payload: IChangePassword,
) => {
  const { currentPassword, newPassword, confirmPassword } = payload;
  const isExistUser = await User.findById(user.id).select("+password");
  if (!isExistUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }

  //current password match — always required when the account has a password
  // (social-only accounts have none and may set one).
  if (isExistUser.password) {
    if (!currentPassword) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Current password is required",
      );
    }
    if (!(await User.isMatchPassword(currentPassword, isExistUser.password))) {
      throw new ApiError(StatusCodes.BAD_REQUEST, "Password is incorrect");
    }
  }

  //newPassword and current password
  if (currentPassword === newPassword) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Please give different password from current password",
    );
  }

  //new password and confirm password check
  if (newPassword !== confirmPassword) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Password and Confirm password doesn't matched",
    );
  }

  //hash password
  const hashPassword = await bcrypt.hash(
    newPassword,
    Number(config.bcrypt_salt_rounds),
  );

  const updateData = {
    password: hashPassword,
    passwordChangedAt: new Date(),
    // log out every other session; the client must login again
    $inc: { tokenVersion: 1 },
  };

  await User.findOneAndUpdate({ _id: user.id }, updateData, { returnDocument: "after" });
  // QA-14 N-10: confirmation to the account owner (security notice).
  void notify("account.password_changed", {
    userId: user.id,
    entityType: "user",
    entityId: user.id,
    dedupeKey: `account.password_changed:${String(user.id)}:${Date.now()}`,
  });
};
