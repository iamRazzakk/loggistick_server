import express from "express";
import auth from "../../middlewares/auth";
import checkDispatcherRoute, { requireDispatcherAction } from "../../middlewares/checkDispatcherRoute";
import { requireAllData } from "../../middlewares/requireAllData";
import { USER_ROLES } from "../../../enums/user";
import { NotifyController } from "./notify.controller";

const router = express.Router();
// QA 25 Dec 2026: Super Admin, or staff given the Notification Management page.
const MANAGE = [
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/settings/notifications"),
  requireAllData,
];
const SEND = [
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  requireDispatcherAction("edit", "/settings/notifications"),
  requireAllData,
];
const ANYONE = auth(USER_ROLES.USER, USER_ROLES.DRIVER, USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN);
const STAFF = auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN);

// Notification Management
router.get("/settings", ...MANAGE, NotifyController.catalog);
router.patch("/settings", ...MANAGE, NotifyController.saveSettings);
router.post("/preview", ...SEND, NotifyController.preview);
router.post("/test-send", ...SEND, NotifyController.testSend);
router.get("/deliveries", ...MANAGE, NotifyController.deliveries);
router.post("/deliveries/:id/resend", ...SEND, NotifyController.resend);

// Own preferences (apps and dashboard)
router.get("/preferences", ANYONE, NotifyController.getPreferences);
router.patch("/preferences", ANYONE, NotifyController.updatePreferences);

// Staff record a rider's / driver's choice (e.g. SMS consent given by phone)
router.get("/preferences/:userId", STAFF, checkDispatcherRoute("/riders"), NotifyController.getPreferencesForUser);
router.patch("/preferences/:userId", STAFF, checkDispatcherRoute("/riders"), NotifyController.updatePreferencesForUser);

// Urgent dashboard notices
router.post("/acknowledge/:id", STAFF, NotifyController.acknowledge);

// Twilio STOP / START (signature checked)
router.post("/sms/inbound", NotifyController.inboundSms);

export const NotifyRoutes = router;
