import { NextFunction, Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { USER_ROLES } from "../../enums/user";
import { getDispatcherAllowedSet } from "../../helpers/dispatcherRouteCache";
import { DispatcherFrontendRoute } from "../../util/permissionRouteList";

// A dispatcher passes when they have any one of the given dashboard pages.
const checkDispatcherRoute =
  (...frontendRoutes: [DispatcherFrontendRoute, ...DispatcherFrontendRoute[]]) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user || req.user.role !== USER_ROLES.DISPATCHER) {
        return next();
      }

      const allowedSet = await getDispatcherAllowedSet(String(req.user.id));

      const allowed = frontendRoutes.some(
        (route) =>
          allowedSet.has(route) ||
          (route === "/fleet/:id" && allowedSet.has("/fleet")),
      );

      if (!allowed) {
        return res.status(StatusCodes.FORBIDDEN).json({
          success: false,
          code: "DISPATCHER_ROUTE_DENIED",
          message: `Dispatcher access denied for route: ${frontendRoutes.join(" or ")}`,
        });
      }

      return next();
    } catch (error) {
      return next(error);
    }
  };

export default checkDispatcherRoute;
