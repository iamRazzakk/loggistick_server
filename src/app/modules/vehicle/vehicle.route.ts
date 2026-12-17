import express from "express";
import { VehicleController } from "./vehicle.controller";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { USER_ROLES } from "../../../enums/user";
import validateRequest from "../../middlewares/validateRequest";
import { VehicleValidations } from "./vehicle.validation";

const router = express.Router();

router
  .route("/")
  .post(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/fleet", "/fleet/:id"),
    validateRequest(VehicleValidations.createVehicleZodSchema),
    VehicleController.createVehicle,
  )
  // Staff only: the list carries VINs, insurance policy numbers and the
  // assigned driver's contact details. Neither mobile app calls it.
  .get(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    VehicleController.getAllVehicles,
  );
router
  .route("/:id")
  .get(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/fleet/:id"),
    VehicleController.getSingleVehicle,
  )
  .patch(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/fleet", "/fleet/:id"),
    validateRequest(VehicleValidations.updateVehicleZodSchema),
    VehicleController.updateVehicle,
  )
  .delete(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/fleet", "/fleet/:id"),
    VehicleController.deleteVehicle,
  );

export const VehicleRoutes = router;
