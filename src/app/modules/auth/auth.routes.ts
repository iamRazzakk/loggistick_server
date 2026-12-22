import express, { NextFunction, Request, Response } from "express";
import { USER_ROLES } from "../../../enums/user";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import validateRequest from "../../middlewares/validateRequest";
import { AuthController } from "./auth.controller";
import { AuthValidation } from "./auth.validation";
import { authLimiter } from "../../../services/rate-limiter";
const router = express.Router();

router.post(
  "/login",
  authLimiter,
  validateRequest(AuthValidation.createLoginZodSchema),
  AuthController.loginUser,
);

router.post(
  "/social-login",
  authLimiter,
  validateRequest(AuthValidation.createSocialLoginZodSchema),
  AuthController.socialLogin,
);

router.post(
  "/forgot-password",
  authLimiter,
  validateRequest(AuthValidation.createForgetPasswordZodSchema),
  AuthController.forgetPassword,
);

router.post("/refresh-token", authLimiter, AuthController.newAccessToken);

router.post(
  "/resend-otp",
  authLimiter,
  validateRequest(AuthValidation.createResendOtpZodSchema),
  AuthController.resendVerificationEmail,
);

router.post(
  "/verify-email",
  authLimiter,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { email, oneTimeCode } = req.body;

      req.body = { email, oneTimeCode: Number(oneTimeCode) };
      next();
    } catch (error) {
      return res
        .status(500)
        .json({ message: "Failed to convert string to number" });
    }
  },
  validateRequest(AuthValidation.createVerifyEmailZodSchema),
  AuthController.verifyEmail,
);

router.post(
  "/reset-password",
  authLimiter,
  validateRequest(AuthValidation.createResetPasswordZodSchema),
  AuthController.resetPassword,
);

router.post(
  "/change-password",
  authLimiter,
  auth(
    USER_ROLES.SUPER_ADMIN,
    USER_ROLES.USER,
    USER_ROLES.DRIVER,
    USER_ROLES.DISPATCHER,
  ),
  checkDispatcherRoute("/profile"),
  validateRequest(AuthValidation.createChangePasswordZodSchema),
  AuthController.changePassword,
);

router.get(
  "/user/:id",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/riders"),
  AuthController.getSingleUserDetails,
);

router.delete(
  "/delete-account",
  auth(USER_ROLES.SUPER_ADMIN),
  AuthController.deleteUser,
);

// ---------------------------------------------------------------------------
// Phase 3: MFA for dashboard staff. No page permission needed: every staff
// account manages its own sign-in security.
// ---------------------------------------------------------------------------
const staffAuth = auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER);
/** Setup at login (MFA_REQUIRED) carries an MFA setup token instead of a session. */
const staffOrSetupToken = (req: Request, res: Response, next: NextFunction) =>
  typeof req.body?.mfaToken === "string" && req.body.mfaToken ? next() : staffAuth(req, res, next);

router.post(
  "/mfa/verify",
  authLimiter,
  validateRequest(AuthValidation.mfaVerifyZodSchema),
  AuthController.mfaVerify,
);
router.get("/mfa/status", staffAuth, AuthController.mfaStatus);
router.post(
  "/mfa/setup",
  authLimiter,
  validateRequest(AuthValidation.mfaSetupZodSchema),
  staffOrSetupToken,
  AuthController.mfaSetup,
);
router.post(
  "/mfa/enable",
  authLimiter,
  validateRequest(AuthValidation.mfaEnableZodSchema),
  staffOrSetupToken,
  AuthController.mfaEnable,
);
router.post(
  "/mfa/disable",
  authLimiter,
  staffAuth,
  validateRequest(AuthValidation.mfaCodeZodSchema),
  AuthController.mfaDisable,
);
router.post(
  "/mfa/recovery-codes",
  authLimiter,
  staffAuth,
  validateRequest(AuthValidation.mfaCodeZodSchema),
  AuthController.mfaRecoveryCodes,
);
router.post("/mfa/reset/:userId", auth(USER_ROLES.SUPER_ADMIN), AuthController.mfaReset);

export const AuthRoutes = router;
