import express from "express";
import { FaqController } from "./faq.controller";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { USER_ROLES } from "../../../enums/user";
import validateRequest from "../../middlewares/validateRequest";
import { FaqValidations } from "./faq.validation";

const router = express.Router();

router
  .route("/")
  .post(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/cms"),
    validateRequest(FaqValidations.createFaqZodSchema),
    FaqController.createFaq,
  )
  .get(
    FaqController.getAllFaqs,
  );

router
  .route("/:id")
  .patch(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/cms"),
    validateRequest(FaqValidations.updateFaqZodSchema),
    FaqController.updateFaq,
  )
  .delete(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/cms"),
    FaqController.deleteFaq,
  );

export const FaqRoutes = router;
