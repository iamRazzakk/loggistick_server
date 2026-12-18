import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { BroadcastNotificationService } from "./broadcast.service";

const sendBroadcast = catchAsync(async (req: Request, res: Response) => {
  const { title, description, audience, countyIds, userIds, channels } = req.body;
  const result = await BroadcastNotificationService.sendBroadcast({
    title,
    description,
    audience,
    countyIds,
    userIds,
    channels,
    sentBy: req.user.id,
  });

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.CREATED,
    message: "Notification queued successfully",
    data: result,
  });
});

const previewBroadcast = catchAsync(async (req: Request, res: Response) => {
  const { title, description, audience, countyIds, userIds, channels } = req.body;
  const result = await BroadcastNotificationService.previewBroadcast({
    title,
    description,
    audience,
    countyIds,
    userIds,
    channels,
    sentBy: req.user.id,
  });

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Broadcast preview",
    data: result,
  });
});

/** QA-14 retest: per-audience recipient counts for the dialog's cards. */
const getAudienceCounts = catchAsync(async (req: Request, res: Response) => {
  const { countyIds, channels } = req.body;
  const result = await BroadcastNotificationService.getAudienceCounts({
    countyIds,
    channels,
    sentBy: req.user.id,
  });

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Audience counts",
    data: result,
  });
});

const getBroadcasts = catchAsync(async (req: Request, res: Response) => {
  const result = await BroadcastNotificationService.getBroadcasts(req.query, req.user);

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Notifications fetched successfully",
    pagination: result.meta,
    data: result.result,
  });
});

export const BroadcastNotificationController = {
  sendBroadcast,
  previewBroadcast,
  getAudienceCounts,
  getBroadcasts,
};
