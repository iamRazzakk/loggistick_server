import express, { NextFunction, Request, Response } from "express";
import multer from "multer";
import { StatusCodes } from "http-status-codes";
import { USER_ROLES } from "../../../enums/user";
import ApiError from "../../../errors/ApiErrors";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import validateRequest from "../../middlewares/validateRequest";
import { RiderEligibilityController } from "./riderEligibility.controller";
import { RiderEligibilityValidation } from "./riderEligibility.validation";

const router = express.Router();
const staff = auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER);
const setupPage = checkDispatcherRoute("/funding-source-setup");

// Referral lists are read in memory (never written to disk): max 10 MB.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = /\.(xlsx|csv)$/i.test(file.originalname);
    if (!ok) return cb(new ApiError(StatusCodes.BAD_REQUEST, "Upload an Excel (.xlsx) or CSV file."));
    cb(null, true);
  },
});
const singleFile = (req: Request, res: Response, next: NextFunction) =>
  upload.single("file")(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE")
      return next(new ApiError(StatusCodes.BAD_REQUEST, "The file is larger than 10 MB."));
    return next(err);
  });

// Rider app: the Funding Sources the signed-in rider is approved under.
router.get("/me/funding-sources", auth(USER_ROLES.USER), RiderEligibilityController.approvedSources);

// Booking form: the passenger's approved Funding Sources.
router.get(
  "/rider/:userId/funding-sources",
  staff,
  checkDispatcherRoute("/bookings"),
  RiderEligibilityController.approvedSources,
);

router.get("/", staff, setupPage, RiderEligibilityController.list);
router.post(
  "/",
  staff,
  setupPage,
  validateRequest(RiderEligibilityValidation.create),
  RiderEligibilityController.create,
);
router.post("/import", staff, setupPage, singleFile, RiderEligibilityController.importFile);
router.get("/:id/history", staff, setupPage, RiderEligibilityController.history);
// QA-01 (Rev4): reconcile an approved record with an existing rider account.
router.get("/:id/candidates", staff, setupPage, RiderEligibilityController.candidates);
router.post(
  "/:id/link",
  staff,
  setupPage,
  validateRequest(RiderEligibilityValidation.link),
  RiderEligibilityController.link,
);
router.patch(
  "/:id",
  staff,
  setupPage,
  validateRequest(RiderEligibilityValidation.update),
  RiderEligibilityController.update,
);
router.patch(
  "/:id/status",
  staff,
  setupPage,
  validateRequest(RiderEligibilityValidation.status),
  RiderEligibilityController.changeStatus,
);

export const RiderEligibilityRoutes = router;
