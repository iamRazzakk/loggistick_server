import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { RoleServices } from "./role.service";

const getRoles = catchAsync(async (_req: Request, res: Response) => {
  const data = await RoleServices.getRolesFromDB();
  sendResponse(res, { success: true, statusCode: StatusCodes.OK, message: "Roles", data });
});

const getCatalog = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Permission catalog",
    data: RoleServices.getPermissionCatalog(),
  });
});

const createRole = catchAsync(async (req: Request, res: Response) => {
  const data = await RoleServices.createRoleIntoDB(req.body, req.user);
  sendResponse(res, { success: true, statusCode: StatusCodes.CREATED, message: "Role created", data });
});

const updateRole = catchAsync(async (req: Request, res: Response) => {
  const data = await RoleServices.updateRoleIntoDB(String(req.params.id), req.body, req.user);
  sendResponse(res, { success: true, statusCode: StatusCodes.OK, message: "Role updated", data });
});

const deleteRole = catchAsync(async (req: Request, res: Response) => {
  const data = await RoleServices.deleteRoleFromDB(String(req.params.id), req.user);
  sendResponse(res, { success: true, statusCode: StatusCodes.OK, message: "Role deleted", data });
});

export const RoleController = { getRoles, getCatalog, createRole, updateRole, deleteRole };
