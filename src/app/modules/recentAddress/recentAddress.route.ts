import express from "express";
import { USER_ROLES } from "../../../enums/user";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { RecentAddressController } from "./recentAddress.controller";

const router = express.Router();

// Rider app: the rider's own recent pickup / drop-off addresses.
router.get("/me", auth(USER_ROLES.USER), RecentAddressController.getMine);

// Dashboard booking form: the chosen passenger's recent addresses.
router.get(
  "/:userId",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/bookings"),
  RecentAddressController.getForUser,
);

export const RecentAddressRoutes = router;
