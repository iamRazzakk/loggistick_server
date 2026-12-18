import express from "express";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { USER_ROLES } from "../../../enums/user";
import { NotifyController } from "./notify.controller";

const router = express.Router();
const ADMIN = auth(USER_ROLES.SUPER_ADMIN);
const ANYONE = auth(USER_ROLES.USER, USER_ROLES.DRIVER, USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN);
const STAFF = auth(USER_ROLES.DISPATCHER, USER_ROLES.SUPER_ADMIN);

// Notification Management (Super Admin)
router.get("/settings", ADMIN, NotifyController.catalog);
router.patch("/settings", ADMIN, NotifyController.saveSettings);
router.post("/preview", ADMIN, NotifyController.preview);
router.post("/test-send", ADMIN, NotifyController.testSend);
router.get("/deliveries", ADMIN, NotifyController.deliveries);
router.post("/deliveries/:id/resend", ADMIN, NotifyController.resend);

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
