import express from "express";
import { USER_ROLES } from "../../../enums/user";
import auth from "../../middlewares/auth";
import { TripActivityController } from "./tripActivity.controller";

const router = express.Router();

// Dashboard "Recent Activity" card (?limit=5) and its full page.
router.get(
  "/",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  TripActivityController.getTripActivities,
);

export const TripActivityRoutes = router;
