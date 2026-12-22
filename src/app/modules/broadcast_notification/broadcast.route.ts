import express from "express";
import { USER_ROLES } from "../../../enums/user";
import { notificationLimiter } from "../../../services/rate-limiter";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import validateRequest from "../../middlewares/validateRequest";
import { BroadcastNotificationController } from "./broadcast.controller";
import { BroadcastValidation } from "./broadcast.validation";

const router = express.Router();

router.post(
  "/send",
  notificationLimiter,
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/push"),
  validateRequest(BroadcastValidation.sendBroadcastZodSchema),
  BroadcastNotificationController.sendBroadcast,
);

// QA-14: who would get it and what it says, without sending.
router.post(
  "/preview",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/push"),
  validateRequest(BroadcastValidation.previewBroadcastZodSchema),
  BroadcastNotificationController.previewBroadcast,
);

// QA-14 retest: recipient count per audience card (same rule as preview).
router.post(
  "/audience-counts",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/push"),
  validateRequest(BroadcastValidation.audienceCountsZodSchema),
  BroadcastNotificationController.getAudienceCounts,
);

router.get(
  "/",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/push"),
  BroadcastNotificationController.getBroadcasts,
);

export const BroadcastNotificationRoutes = router;
