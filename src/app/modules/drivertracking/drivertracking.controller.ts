import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { DriverTrackingServices } from "./drivertracking.service";
import { getLiveDrivers as getLiveDriversData } from "./drivertracking.live";

const recordLocations = catchAsync(async (req: Request, res: Response) => {
  const result = await DriverTrackingServices.recordDriverLocations(
    req.user,
    req.body,
  );
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Locations received",
    data: result,
  });
});

const getDriverTrack = catchAsync(async (req: Request, res: Response) => {
  const result = await DriverTrackingServices.getDriverTrack(
    req.params.driverId,
    req.query,
  );
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Driver track retrieved successfully",
    data: result,
  });
});

/** Dispatch map: every working driver's latest position, with its time. */
const getLiveDrivers = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Live driver positions",
    data: await getLiveDriversData(),
  });
});

export const DriverTrackingController = {
  recordLocations,
  getDriverTrack,
  getLiveDrivers,
};
