import express from "express";
import { VehicleAssignController } from "./vehicleassign.controller";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import { USER_ROLES } from "../../../enums/user";

const router = express.Router();

router
  .route("/")
  .post(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/fleet", "/fleet/:id", "/operations"),
    VehicleAssignController.createVehicleAssign,
  )
  .get(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/operations"),
    VehicleAssignController.getAllVehicleAssigns,
  );

router
  .route("/:id")
  .get(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/operations"),
    VehicleAssignController.getSingleVehicleAssign,
  )
  .patch(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/fleet", "/fleet/:id", "/operations"),
    VehicleAssignController.updateVehicleAssign,
  )
  .delete(
    auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER),
    checkDispatcherRoute("/fleet", "/fleet/:id", "/operations"),
    VehicleAssignController.deleteVehicleAssign,
  );

export const VehicleAssignRoutes = router;
