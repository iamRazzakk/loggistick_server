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
    auth(USER_ROLES.SUPER_ADMIN),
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
    checkDispatcherRoute("/finance"),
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
    checkDispatcherRoute("/finance"),
    FundingSourcesController.getSingleFundingSources,
  )
  .patch(
    auth(USER_ROLES.SUPER_ADMIN),
    validateRequest(FundingSourcesValidations.updateFundingSourcesZodSchema),
    FundingSourcesController.updateFundingSources,
  )
  .delete(
    auth(USER_ROLES.SUPER_ADMIN),
    FundingSourcesController.deleteFundingSources,
  );

// Authorization IDs issued under a funding source (super admin only).
router
  .route("/:id/authorizations")
  .get(auth(USER_ROLES.SUPER_ADMIN), FundingSourcesController.listAuthorizations)
  .post(
    auth(USER_ROLES.SUPER_ADMIN),
    validateRequest(FundingSourcesValidations.authorizationCodesZodSchema),
    FundingSourcesController.addAuthorizations,
  );

router
  .route("/:id/authorizations/:authId")
  .patch(
    auth(USER_ROLES.SUPER_ADMIN),
    validateRequest(FundingSourcesValidations.updateAuthorizationZodSchema),
    FundingSourcesController.updateAuthorization,
  )
  .delete(
    auth(USER_ROLES.SUPER_ADMIN),
    FundingSourcesController.deleteAuthorization,
  );

export const FundingSourcesRoutes = router;