import { NextFunction, Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { getDataScope } from "../../helpers/dataScope";

/**
 * QA-17: for pages whose data can't be split by Funding Source (System Logs
 * hold every Funding Source's edits). Only users who see all data pass.
 */
const requireAllDataScope = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (await getDataScope(req.user)) {
      return res.status(StatusCodes.FORBIDDEN).json({
        success: false,
        code: "DATA_SCOPE_DENIED",
        message: "This page needs access to all data.",
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
};

export default requireAllDataScope;
