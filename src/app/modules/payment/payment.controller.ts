import { Request, Response, NextFunction } from "express";
import { PaymentServices, getPaymentProcessorInfo } from "./payment.service";
import { PaymentCardServices } from "./payment.card.service";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { sendDownload } from "../../../helpers/sendDownload";
const getAllPayments = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const data = await PaymentServices.getAllPaymentsFromDB(req.query, req.user);
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Payments fetched successfully",
      pagination: data.meta,
      data: data.data,
    });
  },
);

const getPaymentOverView = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const data = await PaymentServices.getPaymentOverViewFromDB(req.user);
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: "Payment overview fetched successfully",
      data,
    });
  },
);
const exportAllPaymentsDataInExcelFormat = catchAsync(
  async (req: Request, res: Response) => {
    const file = await PaymentServices.exportAllPaymentsDataInExcelFormatFromDB(
      req.query,
      req.user,
    );
    sendDownload(res, file);
  },
);
const startCardSetup = catchAsync(async (req: Request, res: Response) => {
  const data = await PaymentCardServices.startCardSetup(String(req.user.id));
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Card setup started",
    data,
  });
});

const getCardStatus = catchAsync(async (req: Request, res: Response) => {
  const sessionId =
    typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
  const data = await PaymentCardServices.getCardStatus(String(req.user.id), sessionId);
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: data.hasSavedCard ? "Card is saved" : "No saved card",
    data,
  });
});

const getProcessorInfo = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: "Payment processor",
    data: getPaymentProcessorInfo(),
  });
});

export const PaymentController = {
  getProcessorInfo,
  startCardSetup,
  getCardStatus,
  getAllPayments,
  getPaymentOverView,
  exportAllPaymentsDataInExcelFormat,
};
