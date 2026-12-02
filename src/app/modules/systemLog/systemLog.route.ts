import express from "express";
import { USER_ROLES } from "../../../enums/user";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { SystemLogController } from "./systemLog.controller";

const router = express.Router();

// Audit logs hold before/after values of staff edits: dispatchers need the
// "System Logs" page permission, like the dashboard menu entry.
router.get(
  "/actor-roles",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/dashboard/system-logs"),
  SystemLogController.getActorRoleOptions,
);

router.get(
  "/",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/dashboard/system-logs"),
  SystemLogController.getSystemLogs,
);

export const SystemLogRoutes = router;
