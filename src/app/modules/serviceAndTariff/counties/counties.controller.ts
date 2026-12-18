import { Request, Response } from "express";
import catchAsync from "../../../../shared/catchAsync";
import sendResponse from "../../../../shared/sendResponse";
import { StatusCodes } from "http-status-codes";
import { CountiesService } from "./counties.service";
import ApiError from "../../../../errors/ApiErrors";
import {
  assertRecordInScope,
  getDataScope,
  invalidateDataScope,
  isFundingSourceInScope,
} from "../../../../helpers/dataScope";

/**
 * QA-17: a Funding Source outside the user's data scope reads as not found
 * (detail, edit, delete). The public name list stays as it is: the rider app
 * shows those names at sign-up.
 */
const assertCountyInScope = async (req: Request) =>
  assertRecordInScope(await getDataScope(req.user), String(req.params.id), "County not found");

const createCounties = catchAsync(async (req: Request, res: Response) => {
  // A new Funding Source is outside every limited scope: only all-data users add one.
  if (await getDataScope(req.user)) {
    throw new ApiError(StatusCodes.FORBIDDEN, "Adding a Funding Source needs access to all data.");
  }
  const result = await CountiesService.createCountiesIntoDB(req.body);
  sendResponse(res, {
    statusCode: StatusCodes.CREATED,
    success: true,
    message: "County created successfully",
    data: result,
  });
});

const getAllCounties = catchAsync(async (req: Request, res: Response) => {
  const countyId =
    typeof req.query.countyId === "string" ? req.query.countyId : undefined;
  const fields =
    typeof req.query.fields === "string" ? req.query.fields : undefined;
  const rows = await CountiesService.getAllCountiesFromDB(countyId, fields);
  // Anonymous and unscoped callers get the full list, as before.
  const scope = await getDataScope(req.user);
  const result =
    scope && Array.isArray(rows)
      ? rows.filter((c: { _id?: unknown }) => isFundingSourceInScope(scope, c?._id))
      : rows;
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Counties fetched successfully",
    data: result,
  });
});

const getAllCountiesAdmin = catchAsync(async (req: Request, res: Response) => {
  await assertCountyInScope(req);
  const fields =
    typeof req.query.fields === "string" ? req.query.fields : undefined;
  const result = await CountiesService.getAllCountiesForAdmin(
    req.params.id,
    fields,
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Counties fetched successfully",
    data: result,
  });
});

const getSingleCounty = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  await assertCountyInScope(req);
  const result = await CountiesService.getSingleCountyFromDB(id, req.user?.role);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "County fetched successfully",
    data: result,
  });
});

const updateCounties = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  await assertCountyInScope(req);
  const result = await CountiesService.updateCountiesFromDB(id, req.body, req.user);
  // The organization (payer) may have changed: scopes given by organization change too.
  invalidateDataScope();
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "County updated successfully",
    data: result,
  });
});

const deleteCounties = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  await assertCountyInScope(req);
  const result = await CountiesService.deleteCountiesFromDB(id);
  invalidateDataScope();
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "County deleted successfully",
    data: result,
  });
});

const checkLocation = catchAsync(async (req: Request, res: Response) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const result = await CountiesService.findCountyByLocationFromDB(lng, lat);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "County location checked successfully",
    data: result,
  });
});

const updateCountiesAdmin = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  await assertCountyInScope(req);
  const result = await CountiesService.updateCountiesAdminFromDB(id, req.body, req.user);
  invalidateDataScope();
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "County updated successfully",
    data: result,
  });
});
export const CountiesController = {
  createCounties,
  getAllCounties,
  getSingleCounty,
  updateCounties,
  deleteCounties,
  checkLocation,
  getAllCountiesAdmin,
  updateCountiesAdmin,
};
