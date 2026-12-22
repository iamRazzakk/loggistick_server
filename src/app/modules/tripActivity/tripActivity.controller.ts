import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { TripActivityServices } from "./tripActivity.service";

const getTripActivities = catchAsync(async (req: Request, res: Response) => {
  const result = await TripActivityServices.getTripActivitiesFromDB(req.query, req.user);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Trip activities retrieved successfully",
    pagination: result.meta,
    data: result.data,
  });
});

export const TripActivityController = { getTripActivities };
