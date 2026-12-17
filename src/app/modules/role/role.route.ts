import express from "express";
import { USER_ROLES } from "../../../enums/user";
import auth from "../../middlewares/auth";
import checkDispatcherRoute from "../../middlewares/checkDispatcherRoute";
import validateRequest from "../../middlewares/validateRequest";
import { RoleController } from "./role.controller";
import { RoleValidations } from "./role.validation";

// QA-17 roles live on the User & Role Management page (/staff).
const router = express.Router();
const staff = auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER);

router.get("/catalog", staff, checkDispatcherRoute("/staff"), RoleController.getCatalog);
router
  .route("/")
  .get(staff, checkDispatcherRoute("/staff"), RoleController.getRoles)
  .post(
    staff,
    checkDispatcherRoute("/staff"),
    validateRequest(RoleValidations.createRoleZodSchema),
    RoleController.createRole,
  );
router
  .route("/:id")
  .patch(
    staff,
    checkDispatcherRoute("/staff"),
    validateRequest(RoleValidations.updateRoleZodSchema),
    RoleController.updateRole,
  )
  .delete(staff, checkDispatcherRoute("/staff"), RoleController.deleteRole);

export const RoleRoutes = router;
