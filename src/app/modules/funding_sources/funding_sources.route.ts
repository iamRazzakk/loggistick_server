import express from "express";
import { FundingSourcesController } from "./funding_sources.controller";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { USER_ROLES } from "../../../enums/user";
import validateRequest from "../../middlewares/validateRequest";
import { FundingSourcesValidations } from "./funding_sources.validation";

const router = express.Router();

router
  .route("/")
  .post(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/funding-source-setup"),
    validateRequest(FundingSourcesValidations.createFundingSourcesZodSchema),
    FundingSourcesController.createFundingSources,
  )
  .get(
    auth(
      USER_ROLES.SUPER_ADMIN,
      USER_ROLES.USER,
      USER_ROLES.DISPATCHER,
      USER_ROLES.DRIVER,
    ),
    checkDispatcherRoute(
      "/finance",
      "/funding-sources",
      "/funding-source-setup",
    ),
    FundingSourcesController.getAllFundingSources,
  );

router
  .route("/:id")
  .get(
    auth(
      USER_ROLES.SUPER_ADMIN,
      USER_ROLES.USER,
      USER_ROLES.DISPATCHER,
      USER_ROLES.DRIVER,
    ),
    checkDispatcherRoute(
      "/finance",
      "/funding-sources",
      "/funding-source-setup",
    ),
    FundingSourcesController.getSingleFundingSources,
  )
  .patch(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/funding-source-setup"),
    validateRequest(FundingSourcesValidations.updateFundingSourcesZodSchema),
    FundingSourcesController.updateFundingSources,
  )
  .delete(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/funding-sources"),
    FundingSourcesController.deleteFundingSources,
  );

export const FundingSourcesRoutes = router;