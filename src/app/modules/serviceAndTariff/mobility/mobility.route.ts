import express, { NextFunction, Request, Response } from "express";
import { MobilityController } from "./mobility.controller";
import auth from "../../../middlewares/auth";
import checkDispatcherRoute from "../../../middlewares/checkDispatcherRoute";
import { USER_ROLES } from "../../../../enums/user";
import validateRequest from "../../../middlewares/validateRequest";
import { MobilityValidations } from "./mobility.validation";
import {
  getSingleFilePath,
  getUploadFields,
} from "../../../middlewares/fileUploaderHandlar";
import { stripMongoOperators } from "../../../middlewares/sanitizeMongo";

const router = express.Router();

/**
 * Multipart form → typed body. Runs after multer (which fills req.body after
 * the global sanitizeMongo, so operators are stripped again here). Only
 * coerces fields that were actually sent: a PATCH without `price` must not
 * write price = NaN.
 */
const prepareMobilityBody = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  try {
    const body = stripMongoOperators({ ...(req.body ?? {}) });
    if (body.price !== undefined && body.price !== "") {
      body.price = Number(body.price);
    } else {
      delete body.price;
    }
    if (body.status === "true") body.status = true;
    if (body.status === "false") body.status = false;
    const image = getSingleFilePath(
      req.files as Record<string, Express.Multer.File[]>,
      "image",
    );
    if (image) body.icon = image;
    req.body = body;
    next();
  } catch (error) {
    next(error);
  }
};

router
  .route("/")
  .post(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/settings"),
    // Icon only; the catch-all field list would accept 500 MB media files.
    getUploadFields(["image"]),
    prepareMobilityBody,
    validateRequest(MobilityValidations.createMobilityZodSchema),
    MobilityController.createMobility,
  )
  .get(
    auth(
      USER_ROLES.SUPER_ADMIN,
      USER_ROLES.DISPATCHER,
      USER_ROLES.USER,
      USER_ROLES.DRIVER,
    ),
    checkDispatcherRoute("/settings"),
    MobilityController.getAllMobility,
  );

router
  .route("/:id")
  .get(
    auth(
      USER_ROLES.SUPER_ADMIN,
      USER_ROLES.DISPATCHER,
      USER_ROLES.USER,
      USER_ROLES.DRIVER,
    ),
    checkDispatcherRoute("/settings"),
    MobilityController.getSingleMobility,
  )
  .patch(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/settings"),
    getUploadFields(["image"]),
    prepareMobilityBody,
    // After multer: validating before it saw an empty multipart body.
    validateRequest(MobilityValidations.updateMobilityZodSchema),
    MobilityController.updateMobility,
  )
  .delete(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/settings"),
    MobilityController.deleteMobility,
  );

export const MobilityRoutes = router;
