import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { setAuthCookies, AUTH_COOKIE_REFRESH } from "../../../util/cookie";
import { AuthService } from "./auth.service";
import ApiError from "../../../errors/ApiErrors";
import validEmail from "../../../util/validEmail";
import {
  confirmMfaSetup,
  disableMfa,
  getMfaStatus,
  renewRecoveryCodes,
  resetUserMfa,
  startMfaSetup,
  verifyMfaLogin,
} from "./auth.mfa.service";

/** Session cookies only when the answer is a session (not an MFA step). */
const setCookiesIfSession = (res: Response, result: { accessToken?: unknown; refreshToken?: unknown }) => {
  if (typeof result.accessToken === "string" && typeof result.refreshToken === "string") {
    setAuthCookies(res, result.accessToken, result.refreshToken);
  }
};

const verifyEmail = catchAsync(async (req: Request, res: Response) => {
  const { ...verifyData } = req.body;
  const result = await AuthService.verifyEmailToDB(verifyData);

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: result.message,
    data: result.data,
  });
});

const loginUser = catchAsync(async (req: Request, res: Response) => {
  const { ...loginData } = req.body;
  const result = await AuthService.loginUserFromDB(loginData);

  setCookiesIfSession(res, result as { accessToken?: unknown; refreshToken?: unknown });
  const needsMfa = "mfaToken" in result;
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: needsMfa
      ? "mfaRequired" in result
        ? "Enter the code from your authenticator app"
        : "Set up MFA to continue"
      : "User login successfully",
    data: result,
  });
});

const socialLogin = catchAsync(async (req: Request, res: Response) => {
  const result = await AuthService.socialLoginFromDB(req.body);

  setAuthCookies(res, result.accessToken, result.refreshToken);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "User login successfully",
    data: result,
  });
});

const forgetPassword = catchAsync(async (req: Request, res: Response) => {
  const email = req.body.email;
  const result = await AuthService.forgetPasswordToDB(email);

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Please check your email, we send a OTP!",
    data: result,
  });
});

const resetPassword = catchAsync(async (req: Request, res: Response) => {
  const token = req.headers.authorization;
  const { ...resetData } = req.body;
  const result = await AuthService.resetPasswordToDB(token!, resetData);

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Password reset successfully",
    data: result,
  });
});

const changePassword = catchAsync(async (req: Request, res: Response) => {
  const user = req.user;
  const { ...passwordData } = req.body;
  await AuthService.changePasswordToDB(user, passwordData);

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Password changed successfully",
  });
});

const newAccessToken = catchAsync(async (req: Request, res: Response) => {
  const refreshToken = req.body?.token ?? req.cookies?.[AUTH_COOKIE_REFRESH];
  const result = await AuthService.newAccessTokenToUser(refreshToken);

  setAuthCookies(res, result.accessToken, result.refreshToken);

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Generate Access Token successfully",
    data: {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
    },
  });
});

const resendVerificationEmail = catchAsync(
  async (req: Request, res: Response) => {
    const { email } = req.body;
    if (!validEmail(email) || typeof email !== "string") {
      throw new ApiError(StatusCodes.BAD_REQUEST, "Email is required!");
    }
    const result = await AuthService.resendVerificationEmailToDB(email);

    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.OK,
      message: "Generate OTP and send successfully",
      data: result,
    });
  },
);

const getSingleUserDetails = catchAsync(
  async (req: Request, res: Response) => {
    const result = await AuthService.getSingleUserDetailsFromDB(req.params.id, req.user);

    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.OK,
      message: "User details retrieved successfully",
      data: result,
    });
  },
);

// delete user
const deleteUser = catchAsync(async (req: Request, res: Response) => {
  const result = await AuthService.deleteUserFromDB(
    req.user,
    req.body.password,
  );

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Account Deleted successfully",
    data: result,
  });
});

// ---------------------------------------------------------------------------
// Phase 3: MFA
// ---------------------------------------------------------------------------

const mfaVerify = catchAsync(async (req: Request, res: Response) => {
  const result = await verifyMfaLogin(req.body.mfaToken, req.body.code);
  setCookiesIfSession(res, result);
  sendResponse(res, { success: true, statusCode: StatusCodes.OK, message: "User login successfully", data: result });
});

const mfaStatus = catchAsync(async (req: Request, res: Response) => {
  const data = await getMfaStatus(req.user);
  sendResponse(res, { success: true, statusCode: StatusCodes.OK, message: "MFA status", data });
});

const mfaSetup = catchAsync(async (req: Request, res: Response) => {
  const data = await startMfaSetup(req.user, req.body?.mfaToken);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Scan the code with your authenticator app",
    data,
  });
});

const mfaEnable = catchAsync(async (req: Request, res: Response) => {
  const result = await confirmMfaSetup(req.user, req.body.code, req.body?.mfaToken);
  setCookiesIfSession(res, result);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "MFA is on. Keep your recovery codes somewhere safe.",
    data: result,
  });
});

const mfaDisable = catchAsync(async (req: Request, res: Response) => {
  const data = await disableMfa(req.user, req.body.code);
  sendResponse(res, { success: true, statusCode: StatusCodes.OK, message: "MFA is off", data });
});

const mfaRecoveryCodes = catchAsync(async (req: Request, res: Response) => {
  const data = await renewRecoveryCodes(req.user, req.body.code);
  sendResponse(res, { success: true, statusCode: StatusCodes.OK, message: "New recovery codes", data });
});

const mfaReset = catchAsync(async (req: Request, res: Response) => {
  const data = await resetUserMfa(req.user, String(req.params.userId));
  sendResponse(res, { success: true, statusCode: StatusCodes.OK, message: "MFA reset", data });
});

export const AuthController = {
  mfaVerify,
  mfaStatus,
  mfaSetup,
  mfaEnable,
  mfaDisable,
  mfaRecoveryCodes,
  mfaReset,
  verifyEmail,
  loginUser,
  socialLogin,
  forgetPassword,
  resetPassword,
  changePassword,
  newAccessToken,
  resendVerificationEmail,
  getSingleUserDetails,
  deleteUser,
};
