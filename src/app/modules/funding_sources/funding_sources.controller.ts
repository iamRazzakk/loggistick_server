import { Request, Response, NextFunction } from "express";
import { FundingSourcesServices } from "./funding_sources.service";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../errors/ApiErrors";
import { getDataScope } from "../../../helpers/dataScope";
import { County } from "../serviceAndTariff";
import { FundingSources } from "./funding_sources.model";

/**
 * QA-17: programs a user limited to some Funding Sources may see: those linked
 * to one of their Funding Sources (County.fundingSourceId or the program's
 * defaultCountyId). null = all.
 */
const allowedProgramIds = async (user?: JwtPayload): Promise<Set<string> | null> => {
  const scope = await getDataScope(user);
  if (!scope) return null;
  const [viaCounty, viaDefault] = await Promise.all([
    County.distinct("fundingSourceId", { _id: { $in: scope.countyIds } }),
    FundingSources.distinct("_id", { defaultCountyId: { $in: scope.countyIds } }),
  ]);
  return new Set([...viaCounty, ...viaDefault].filter(Boolean).map(String));
};

const assertProgramInScope = async (req: Request) => {
  const allowed = await allowedProgramIds(req.user);
  if (allowed && !allowed.has(String(req.params.id))) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Funding source not found");
  }
};

const createFundingSources = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    if (await getDataScope(req.user)) {
      throw new ApiError(StatusCodes.FORBIDDEN, "Adding a funding program needs access to all data.");
    }
    const result = await FundingSourcesServices.createFundingSourcesIntoDB(
      req.body,
    );
    sendResponse(res, {
      statusCode: StatusCodes.CREATED,
      success: true,
      message: "Funding sources created successfully",
      data: result,
    });
  },
);

const getAllFundingSources = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const all = await FundingSourcesServices.getAllFundingSourcesFromDB();
    const allowed = await allowedProgramIds(req.user);
    const result =
      allowed && Array.isArray(all)
        ? all.filter((p) => allowed.has(String((p as { _id?: unknown })._id)))
        : all;
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Funding sources fetched successfully",
      data: result,
    });
  },
);

const getSingleFundingSources = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    await assertProgramInScope(req);
    const result = await FundingSourcesServices.getSingleFundingSourcesFromDB(
      req.params.id,
    );
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Funding sources fetched successfully",
      data: result,
    });
  },
);

const updateFundingSources = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    await assertProgramInScope(req);
    const result = await FundingSourcesServices.updateFundingSourcesInDB(
      req.params.id,
      req.body,
    );
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Funding sources updated successfully",
      data: result,
    });
  },
);

const deleteFundingSources = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    await assertProgramInScope(req);
    const result = await FundingSourcesServices.deleteFundingSourcesFromDB(
      req.params.id,
    );
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Funding sources deleted successfully",
      data: result,
    });
  },
);

export const FundingSourcesController = {
  createFundingSources,
  getAllFundingSources,
  getSingleFundingSources,
  updateFundingSources,
  deleteFundingSources,
};
