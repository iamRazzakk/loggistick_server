import { Request, Response } from "express";
import catchAsync from "../../../shared/catchAsync";
import { UserManagementServices } from "./user-management.service";
import sendResponse from "../../../shared/sendResponse";
import { StatusCodes } from "http-status-codes";

const createUserManagement = catchAsync(async (req: Request, res: Response) => {
  const result = await UserManagementServices.createUserManagement(req.body, req.user);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.CREATED,
    message: result.credentialsEmailSent
      ? "Rider created and verified. A link to set their password was emailed."
      : "Rider created and verified, but the set-password email could not be sent. The rider can use Forgot password in the app.",
    data: result,
  });
});

const updateRiderCoPayExempt = catchAsync(
  async (req: Request, res: Response) => {
    const result = await UserManagementServices.updateRiderCoPayExempt(
      String(req.params.id),
      req.body.isCoPayExempt,
      req.user,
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

const updateRider = catchAsync(async (req: Request, res: Response) => {
  const result = await UserManagementServices.updateRider(
    String(req.params.id),
    req.body,
    req.user,
  );
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Rider profile updated",
    data: result,
  });
});

export const UserManagementController = {
  createUserManagement,
  updateRider,
  updateRiderCoPayExempt,
};
