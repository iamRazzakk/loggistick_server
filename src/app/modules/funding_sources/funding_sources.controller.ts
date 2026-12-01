import { Request, Response, NextFunction } from "express";
import { FundingSourcesServices } from "./funding_sources.service";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { StatusCodes } from "http-status-codes";
import { FundingAuthorizationServices } from "./funding_authorization.service";

const createFundingSources = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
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
    const result = await FundingSourcesServices.getAllFundingSourcesFromDB();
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

const addAuthorizations = catchAsync(async (req: Request, res: Response) => {
  const result = await FundingAuthorizationServices.addAuthorizations(
    req.params.id,
    req.body,
    req.user?.id,
  );
  sendResponse(res, {
    statusCode: StatusCodes.CREATED,
    success: true,
    message: `${result.added} authorization ID(s) added`,
    data: result,
  });
});

const listAuthorizations = catchAsync(async (req: Request, res: Response) => {
  const result = await FundingAuthorizationServices.listAuthorizations(
    req.params.id,
    req.query,
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Authorization IDs fetched successfully",
    pagination: result.meta,
    data: { summary: result.summary, items: result.data },
  });
});

const updateAuthorization = catchAsync(async (req: Request, res: Response) => {
  const result = await FundingAuthorizationServices.updateAuthorization(
    req.params.id,
    req.params.authId,
    req.body,
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Authorization ID updated successfully",
    data: result,
  });
});

const deleteAuthorization = catchAsync(async (req: Request, res: Response) => {
  const result = await FundingAuthorizationServices.deleteAuthorization(
    req.params.id,
    req.params.authId,
  );
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Authorization ID deleted successfully",
    data: result,
  });
});

export const FundingSourcesController = {
  addAuthorizations,
  listAuthorizations,
  updateAuthorization,
  deleteAuthorization,
  createFundingSources,
  getAllFundingSources,
  getSingleFundingSources,
  updateFundingSources,
  deleteFundingSources,
};
