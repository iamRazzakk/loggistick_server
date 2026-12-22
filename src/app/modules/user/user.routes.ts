import express, { NextFunction, Request, Response } from "express";
import { USER_ROLES } from "../../../enums/user";
import { UserController } from "./user.controller";
import auth from "../../middlewares/auth";
import checkDispatcherRoute, {
  requireDispatcherAction,
} from "../../middlewares/checkDispatcherRoute";
import validateRequest from "../../middlewares/validateRequest";
import { UserValidation } from "./user.validation";
import {
  getMultipleFilePaths,
  getSingleFilePath,
  getUploadFields,
} from "../../middlewares/fileUploaderHandlar";
import { parseRequestBody } from "../../middlewares/parseBody";
import { parseBody } from "../../../util/parse";
import { signupLimiter } from "../../../services/rate-limiter";

const router = express.Router();

const ANY_LOGGED_IN = [
  USER_ROLES.SUPER_ADMIN,
  USER_ROLES.DISPATCHER,
  USER_ROLES.USER,
  USER_ROLES.DRIVER,
];

// Device push token: save the current one / remove it on logout.
router
  .route("/fcm-token")
  .patch(
    auth(...ANY_LOGGED_IN),
    validateRequest(UserValidation.fcmTokenZodSchema),
    UserController.updateFcmToken,
  )
  .delete(auth(...ANY_LOGGED_IN), UserController.removeFcmToken);

router.get(
  "/profile",
  auth(
    USER_ROLES.SUPER_ADMIN,
    USER_ROLES.DISPATCHER,
    USER_ROLES.USER,
    USER_ROLES.DRIVER,
  ),
  checkDispatcherRoute("/profile"),
  UserController.getUserProfile,
);

router
  .route("/")
  .post(
    signupLimiter,
    // Public route: only license/profile images, max 20MB each
    getUploadFields([
      "image",
      "driverData.licenseImage",
      "driverData[licenseImage]",
    ]),
    parseRequestBody(),
    async (req: Request, _res: Response, next: NextFunction) => {
      try {
        const data = req.body;
        const licenseImage = getMultipleFilePaths(
          req.files as Record<string, Express.Multer.File[]>,
          "driverData.licenseImage",
        );

        // Backward compatibility for the previous multipart field names.
        licenseImage.push(
          ...getMultipleFilePaths(
            req.files as Record<string, Express.Multer.File[]>,
            "driverData[licenseImage]",
          ),
          ...getMultipleFilePaths(
            req.files as Record<string, Express.Multer.File[]>,
            "image",
          ),
        );

        if (licenseImage.length) {
          req.body.driverData = {
            ...req.body.driverData,
            licenseImage,
          };
        }
        req.body = parseBody(data);
        next();
      } catch (error) {
        next(error);
      }
    },
    // validateRequest(UserValidation.createUserZodSchema),
    UserController.createUser,
  )
  .patch(
    auth(
      USER_ROLES.SUPER_ADMIN,
      USER_ROLES.DISPATCHER,
      USER_ROLES.USER,
      USER_ROLES.DRIVER,
    ),
    checkDispatcherRoute("/profile"),
    getUploadFields(["image"]),
    async (req: Request, _res: Response, next: NextFunction) => {
      try {
        const data = req.body;
        const profilePath = getSingleFilePath(
          req.files as Record<string, Express.Multer.File[]>,
          "image",
        );
        if (profilePath) {
          data.profile = profilePath;
        }
        // need to parse the body
        req.body = parseBody(data);
        next();
      } catch (error) {
        next(error);
      }
    },
    UserController.updateProfile,
  );

// banned user and driver
router.patch(
  "/banned/:id",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  UserController.bannedUserAndDriver,
);

// dispatcher
router
  .route("/dispatcher")
  .post(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/staff"),
    UserController.createDispatcherAsAdmin,
  )
  .get(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/staff"),
    UserController.getAllDispatchers,
  );

// Phase 3: take an invitation back (the link stops working).
router.post(
  "/dispatcher/:id/revoke-invite",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  requireDispatcherAction("edit", "/staff"),
  UserController.revokeDispatcherInvite,
);
// Phase 3: invitation audit (sender, user, role, data access, time, status).
router.get(
  "/invites",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/staff"),
  UserController.getInviteLogs,
);

router.post(
  "/dispatcher/:id/resend-invite",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  requireDispatcherAction("edit", "/staff"),
  UserController.resendDispatcherInvite,
);

router.patch(
  "/dispatcher/:id/access",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/staff"),
  validateRequest(UserValidation.updateDispatcherAccessZodSchema),
  UserController.updateDispatcherAccess,
);

router.delete(
  "/dispatcher/:id/dashboard-access",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/staff"),
  UserController.removeDashboardAccess,
);

router.patch(
  "/dispatcher/:id/routes",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/staff"),
  validateRequest(UserValidation.updateDispatcherRoutesZodSchema),
  UserController.updateDispatcherRoutes,
);
router.route("/driver")
.post(
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/drivers"),
  getUploadFields(["image", "driverData.licenseImage", "driverData[licenseImage]"]),
  async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const data = parseBody<Record<string, any>>(req.body);

      const licenseImage = getMultipleFilePaths(
        req.files as Record<string, Express.Multer.File[]>,
        "driverData.licenseImage",
      );

      // Keep accepting the previous bracket-style multipart key.
      licenseImage.push(
        ...getMultipleFilePaths(
          req.files as Record<string, Express.Multer.File[]>,
          "driverData[licenseImage]",
        ),
      );

      if (licenseImage.length) {
        data.driverData = {
          ...(data.driverData || []),
          licenseImage,
        };
      }

      req.body = data;
      next();
    } catch (error) {
      next(error);
    }
  },
  UserController.createDriverAsAdmin,
);

router
  .route("/drivers")
  .get(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.USER, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/drivers"),
    UserController.getAllDrivers,
  );

router
  .route("/riders")
  .get(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/riders"),
    UserController.getAllRiders,
  );

router
  .route("/driver-applications")
  .get(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/applications"),
    UserController.getAllDriverApplications,
  );

router.patch(
  "/driver-application",
  auth(USER_ROLES.DRIVER),
  getUploadFields(["image", "driverData.licenseImage", "driverData[licenseImage]"]),
  async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const data = parseBody<Record<string, any>>(req.body);
      const newLicenseImages = getMultipleFilePaths(
        req.files as Record<string, Express.Multer.File[]>,
        "driverData.licenseImage",
      );

      // Keep accepting the previous bracket-style multipart key.
      newLicenseImages.push(
        ...getMultipleFilePaths(
          req.files as Record<string, Express.Multer.File[]>,
          "driverData[licenseImage]",
        ),
      );

      if (data.driverData && typeof data.driverData === "object") {
        delete data.driverData.licenseImage;
      }
      data.newLicenseImages = newLicenseImages;
      req.body = data;
      next();
    } catch (error) {
      next(error);
    }
  },
  UserController.updateDriverApplication,
);

export const UserRoutes = router;
