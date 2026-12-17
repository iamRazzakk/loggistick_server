import express from "express";
import { USER_ROLES } from "../../../enums/user";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { DriverDocumentController as C } from "./driverDocuments.controller";
import { documentUpload } from "./driverDocuments.upload";

const router = express.Router();
const staff = auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER);
// Document requirements: Super Admin, or a dispatcher with the Applications page.
const admin = [
  auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
  checkDispatcherRoute("/applications"),
];
const driver = auth(USER_ROLES.DRIVER);

// Driver App builds its upload list from this (no hard-coded list).
router.get("/categories", auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER, USER_ROLES.DRIVER), C.categories);
// Admin: which documents drivers must provide.
router.post("/categories", admin, C.createCategory);
router.patch("/categories/:id", admin, C.updateCategory);
router.delete("/categories/:id", admin, C.archiveCategory);
router.get("/policy", staff, C.policy);
router.patch("/policy", admin, C.updatePolicy);

// Driver: own documents and uploads (multipart: front + back, or file).
router.get("/me", driver, C.mine);
router.post("/me/:category", driver, documentUpload, C.upload);

// Review (Applications / Drivers pages).
router.get("/driver/:driverId", staff, checkDispatcherRoute("/applications"), C.forDriver);
router.patch("/:id/review", staff, checkDispatcherRoute("/applications"), C.review);

// The file itself: its driver or staff.
router.get("/:id/file/:side", auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER, USER_ROLES.DRIVER), C.file);

export const DriverDocumentRoutes = router;
