import express from "express";
import { USER_ROLES } from "../../../enums/user";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import requireAllDataScope from "../../middlewares/requireAllDataScope";
import { SystemLogController } from "./systemLog.controller";

const router = express.Router();

// Audit logs hold before/after values of staff edits: dispatchers need the
// "System Logs" page permission, like the dashboard menu entry. Logs span
// every Funding Source, so staff limited to some of them can't read them (QA-17).
router.get(
  "/actor-roles",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/dashboard/system-logs"),
  requireAllDataScope,
  SystemLogController.getActorRoleOptions,
);

router.get(
  "/",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/dashboard/system-logs"),
  requireAllDataScope,
  SystemLogController.getSystemLogs,
);

export const SystemLogRoutes = router;
