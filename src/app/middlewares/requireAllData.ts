import { NextFunction, Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../errors/ApiErrors";
import { getDataScope } from "../../helpers/dataScope";

/**
 * For pages that span every Funding Source (global notification settings and
 * delivery history): staff limited to some Funding Sources are refused.
 */
export const requireAllData = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    if (await getDataScope(req.user)) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "This page covers every funding source. Your access is limited to some of them.",
      );
    }
    next();
  } catch (error) {
    next(error);
  }
};
