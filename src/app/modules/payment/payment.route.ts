import express from "express";
import { PaymentController } from "./payment.controller";
import auth from "../../middlewares/auth";
import checkDispatcherRoute, {
  requireDispatcherAction,
} from "../../middlewares/checkDispatcherRoute";
import { USER_ROLES } from "../../../enums/user";

const router = express.Router();

// Rider-only: save a card once after login (Stripe setup mode, no charge).
router.post("/setup-card", auth(USER_ROLES.USER), PaymentController.startCardSetup);
router.get("/card-status", auth(USER_ROLES.USER), PaymentController.getCardStatus);

router.get(
  "/",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/transactions", "/finance"),
  PaymentController.getAllPayments,
);
// Test or live keys, and whether card holds are on (no key is ever returned).
router.get(
  "/processor",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/transactions", "/finance", "/funding-source-setup"),
  PaymentController.getProcessorInfo,
);
router.get(
  "/overview",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/transactions", "/finance"),
  PaymentController.getPaymentOverView,
);
router.get(
  "/export",
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  requireDispatcherAction("export", "/transactions", "/finance"),
  PaymentController.exportAllPaymentsDataInExcelFormat,
);
export const PaymentRoutes = router;
