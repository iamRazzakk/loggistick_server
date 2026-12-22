/** Email verification by OTP. */
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { emailHelper } from "../../../helpers/emailHelper";
import { emailTemplate } from "../../../shared/emailTemplate";
import { IVerifyEmail } from "../../../types/auth";
import { ResetToken } from "../resetToken";
import { User } from "../user";
import { jwtHelpers } from "../../../helpers/jwtHelper";
import { notifyStaff } from "../../../helpers/notificationsHelper";
import { notify } from "../notify";
import { USER_ROLES } from "../../../enums/user";
import {
  RESET_TOKEN_TTL_MS,
  consumeOtp,
  newOtp,
  newResetToken,
  saveOtp,
} from "./auth.otp";

//verify email
export const verifyEmailToDB = async (payload: IVerifyEmail) => {
  const { oneTimeCode } = payload;
  const email = String(payload.email ?? "").trim().toLowerCase();
  const isExistUser = await User.findOne({ email }).lean();
  if (!isExistUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }

  // Burns the code after 5 wrong guesses; single use on success.
  await consumeOtp(String(isExistUser.email), oneTimeCode);

  let message;
  let data;

  if (!isExistUser.verified) {
    await User.findOneAndUpdate({ email }, { verified: true });
    // QA-14: a new driver's application reaches dispatch once their email is
    // confirmed (a real applicant, not an abandoned sign-up). The notice
    // opens that application for review.
    if (
      isExistUser.role === USER_ROLES.DRIVER &&
      (isExistUser.applicationStatus ?? "pending") === "pending"
    ) {
      const name =
        [isExistUser.firstName, isExistUser.lastName].filter(Boolean).join(" ").trim() ||
        email;
      await notifyStaff({
        event: "driver_application.submitted",
        text: `${name} submitted a driver application`,
        description: "A new driver application is ready for review.",
        entityType: "driver_application",
        entityId: String(isExistUser._id),
        sender: isExistUser._id,
        dedupeKey: `driver_application.submitted:${String(isExistUser._id)}:signup`,
      });
      // QA-14 N-05: applicant confirmation + staff email (dashboard is the notice above).
      void notify("driver_application.received", {
        userId: isExistUser._id,
        entityType: "driver_application",
        entityId: isExistUser._id,
        vars: { name },
        dedupeKey: `driver_application.received:${String(isExistUser._id)}:signup`,
      });
    }
    message = "Email verify successfully";
    data = {
      accessToken: jwtHelpers.createAccessToken({
        id: isExistUser._id.toString(),
        role: isExistUser.role,
        tokenVersion: isExistUser.tokenVersion,
      }),
    };
  } else {
    await User.findOneAndUpdate(
      { _id: isExistUser._id },
      {
        isResetPassword: true,
      },
    );

    // One active reset token per user; only its hash is stored.
    const { raw, hash } = newResetToken();
    await ResetToken.deleteMany({ user: isExistUser._id });
    await ResetToken.create({
      user: isExistUser._id,
      token: hash,
      expireAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
    });
    message =
      "Verification Successful: Please securely store and utilize this code for reset password";
    data = raw;
  }
  return { data, message };
};

export const resendVerificationEmailToDB = async (email: string) => {
  // Find the user by ID
  const existingUser: any = await User.findOne({
    email: String(email ?? "").trim().toLowerCase(),
  }).lean();

  if (!existingUser) {
    throw new ApiError(
      StatusCodes.NOT_FOUND,
      "User with this email does not exist!",
    );
  }

  // Generate OTP and prepare email
  const otp = newOtp();
  const emailValues = {
    name: existingUser.firstName,
    otp,
    email: existingUser.email,
  };

  const accountEmailTemplate = emailTemplate.createAccount(emailValues);
  emailHelper.sendEmail(accountEmailTemplate);

  // 3 minutes (redis EX is in seconds; this used to be 3 * 60000 = 50 hours).
  // The wrong-guess counter is NOT reset here.
  await saveOtp(String(existingUser.email), otp);
};
