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

export const UserManagementRoutes = router;
