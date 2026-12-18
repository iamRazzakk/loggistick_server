import express from "express";
import { UserManagementController } from "./user-management.controller";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { USER_ROLES } from "../../../enums/user";
import validateRequest from "../../middlewares/validateRequest";
import { UserManagementValidations } from "./user-management.validation";

const router = express.Router();

router.post(
  "/",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/riders"),
  validateRequest(UserManagementValidations.createRiderZodSchema),
  UserManagementController.createUserManagement,
);

// Turn "100% free" (no co-pay, no card) on or off for a rider.
router.patch(
  "/:id/copay-exempt",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/riders"),
  validateRequest(UserManagementValidations.updateCoPayExemptZodSchema),
  UserManagementController.updateRiderCoPayExempt,
);

// Staff edits a rider's profile, Funding Source and Authorization ID.
router.patch(
  "/:id",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/riders"),
  validateRequest(UserManagementValidations.updateRiderZodSchema),
  UserManagementController.updateRider,
);

export const UserManagementRoutes = router;
