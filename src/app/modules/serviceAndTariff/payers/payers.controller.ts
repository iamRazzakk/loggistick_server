import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../../shared/catchAsync";
import sendResponse from "../../../../shared/sendResponse";
import { PayersServices } from "./payers.service";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../../errors/ApiErrors";
import { getDataScope } from "../../../../helpers/dataScope";
import { County } from "../counties/counties.model";

/**
 * QA-17: organizations (payers) a user limited to some Funding Sources may see:
 * those paying for one of their Funding Sources. null = all.
 */
const allowedPayerIds = async (user?: JwtPayload): Promise<Set<string> | null> => {
  const scope = await getDataScope(user);
  if (!scope) return null;
  const ids = await County.distinct("payersId", { _id: { $in: scope.countyIds } });
  return new Set(ids.filter(Boolean).map(String));
};

const onlyAllowed = <T>(rows: T, allowed: Set<string> | null): T =>
  allowed && Array.isArray(rows)
    ? (rows.filter((p: { _id?: unknown }) => allowed.has(String(p?._id))) as unknown as T)
    : rows;

const assertPayerInScope = async (req: Request) => {
  const allowed = await allowedPayerIds(req.user);
  if (allowed && !allowed.has(String(req.params.id))) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Payer not found");
  }
};

const createPayers = catchAsync(async (req: Request, res: Response) => {
  if (await getDataScope(req.user)) {
    throw new ApiError(StatusCodes.FORBIDDEN, "Adding an organization needs access to all data.");
  }
  const result = await PayersServices.createPayersIntoDB(req.body);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.CREATED,
    message: "Payer created successfully",
    data: result,
  });
});

const getAllPayers = catchAsync(async (req: Request, res: Response) => {
  const result = onlyAllowed(await PayersServices.getAllPayersFromDB(), await allowedPayerIds(req.user));
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Payers fetched successfully",
    data: result,
  });
});

const getAllPayersForAdmin = catchAsync(async (req: Request, res: Response) => {
  const result = onlyAllowed(
    await PayersServices.getAllPayersForAdminFromDB(),
    await allowedPayerIds(req.user),
  );
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Payers fetched successfully",
    data: result,
  });
});

const getSinglePayers = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  await assertPayerInScope(req);
  const result = await PayersServices.getSinglePayersFromDB(id);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Payer fetched successfully",
    data: result,
  });
});

const updatePayers = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  await assertPayerInScope(req);
  const result = await PayersServices.updatePayersFromDB(id, req.body);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Payer updated successfully",
    data: result,
  });
});

const deletePayers = catchAsync(async (req: Request, res: Response) => {
  const { id } = req.params;
  await assertPayerInScope(req);
  const result = await PayersServices.deletePayersFromDB(id);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Payer deleted successfully",
    data: result,
  });
});

export const PayersController = {
  createPayers,
  getAllPayers,
  getAllPayersForAdmin,
  getSinglePayers,
  updatePayers,
  deletePayers,
};
