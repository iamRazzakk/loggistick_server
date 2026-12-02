import express, { NextFunction, Request, Response } from "express";
import { USER_ROLES } from "../../../enums/user";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { MessageController } from "./message.controller";
import { getSingleFilePath, getUploadFields } from "../../middlewares/fileUploaderHandlar";
const router = express.Router();

router.post(
  "/",
  auth(
    USER_ROLES.SUPER_ADMIN,
    USER_ROLES.DISPATCHER,
    USER_ROLES.USER,
    USER_ROLES.DRIVER,
  ),
  checkDispatcherRoute("/support"),
  // Chat attachments are images only (20MB), not every upload field (500MB).
  getUploadFields(["image"]),
  async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const data = req.body;
      const image = getSingleFilePath(
        req.files as Record<string, Express.Multer.File[]>,
        "image",
      );
      data.image = image;
      req.body = data;
      next();
    } catch (error) {
      next(error as Error);
    }
  },

  MessageController.sendMessage,
);
router.get(
  "/:id",
  auth(
    USER_ROLES.SUPER_ADMIN,
    USER_ROLES.DISPATCHER,
    USER_ROLES.USER,
    USER_ROLES.DRIVER,
  ),
  checkDispatcherRoute("/support"),
  MessageController.getMessage,
);

export const MessageRoutes = router;
