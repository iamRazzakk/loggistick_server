/**
 * Authentication use cases, grouped by intent: sessions (login, social
 * login, token refresh), passwords, email verification and account actions.
 * This file only assembles the AuthService the controller uses.
 */
import {
  loginUserFromDB,
  newAccessTokenToUser,
  socialLoginFromDB,
} from "./auth.session.service";
import {
  changePasswordToDB,
  forgetPasswordToDB,
  resetPasswordToDB,
} from "./auth.password.service";
import {
  resendVerificationEmailToDB,
  verifyEmailToDB,
} from "./auth.verification.service";
import {
  deleteUserFromDB,
  getSingleUserDetailsFromDB,
} from "./auth.account.service";

export const AuthService = {
  verifyEmailToDB,
  loginUserFromDB,
  forgetPasswordToDB,
  resetPasswordToDB,
  changePasswordToDB,
  newAccessTokenToUser,
  resendVerificationEmailToDB,
  socialLoginFromDB,
  deleteUserFromDB,
  getSingleUserDetailsFromDB,
};
