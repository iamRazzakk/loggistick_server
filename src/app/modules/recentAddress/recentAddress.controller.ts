import { getDataScope } from "../../../helpers/dataScope";
import { assertRiderInScope } from "../user";
import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { pastAddressUses } from "./recentAddress.history";
import { RecentAddressServices } from "./recentAddress.service";

/** The list, checked against the passenger's earlier trips (R3-1). */
const listFor = async (userId: string, limit: unknown) =>
  RecentAddressServices.getRecentAddresses(userId, limit, await pastAddressUses(userId));

const send = (res: Response, data: unknown) =>
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Recent addresses retrieved successfully",
    data,
  });

/** The signed-in passenger's own list. */
const getMine = catchAsync(async (req: Request, res: Response) => {
  send(res, await listFor(String(req.user.id), req.query.limit));
});

/** Staff booking for a passenger: that passenger's list. */
const getForUser = catchAsync(async (req: Request, res: Response) => {
  // QA-17: staff limited to some Funding Sources only see their riders' addresses.
  await assertRiderInScope(await getDataScope(req.user), String(req.params.userId));
  send(res, await listFor(String(req.params.userId), req.query.limit));
});

export const RecentAddressController = { getMine, getForUser };
