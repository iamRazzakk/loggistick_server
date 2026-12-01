import { Request, Response } from "express";
import catchAsync from "../../../shared/catchAsync";
import { UserManagementServices } from "./user-management.service";
import sendResponse from "../../../shared/sendResponse";
import { StatusCodes } from "http-status-codes";

const createUserManagement = catchAsync(async (req: Request, res: Response) => {
  const result = await UserManagementServices.createUserManagement(req.body);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.CREATED,
    message: result.credentialsEmailSent
      ? "Rider created and verified. Login details were emailed to the rider."
      : "Rider created and verified, but the login email could not be sent.",
    data: result,
  });
});

const updateRiderCoPayExempt = catchAsync(
  async (req: Request, res: Response) => {
    const result = await UserManagementServices.updateRiderCoPayExempt(
      String(req.params.id),
      req.body.isCoPayExempt,
    );
    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.OK,
      message: result.isCoPayExempt
        ? "Rider is now 100% free (no co-pay)."
        : "Rider now pays the normal co-pay.",
      data: result,
    });
  },
);

export const UserManagementController = {
  createUserManagement,
  updateRiderCoPayExempt,
};
