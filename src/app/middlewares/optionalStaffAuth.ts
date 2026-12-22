import { NextFunction, Request, Response } from "express";
import { USER_ROLES } from "../../enums/user";
import auth from "./auth";

/**
 * For public routes that dashboard staff also use: a valid staff session sets
 * `req.user` (so QA-17 data scope applies); no token, a bad token or any other
 * role leaves the request anonymous, exactly as before. Never rejects.
 */
const checkStaff = auth(USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER);

const optionalStaffAuth = (req: Request, res: Response, next: NextFunction) => {
  checkStaff(req, res, (error?: unknown) => {
    if (error) req.user = undefined as never;
    next();
  });
};

export default optionalStaffAuth;
