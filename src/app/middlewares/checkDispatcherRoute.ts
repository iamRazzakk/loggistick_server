import { NextFunction, Request, RequestHandler, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { USER_ROLES } from "../../enums/user";
import { getDispatcherAllowedSet } from "../../helpers/dispatcherRouteCache";
import {
  DispatcherFrontendRoute,
  PermissionAction,
  hasPermission,
} from "../../util/permissionRouteList";

type Pages = [DispatcherFrontendRoute, ...DispatcherFrontendRoute[]];

/** GET = view, POST = create, PATCH/PUT = edit, DELETE = delete. */
export const actionForMethod = (method?: string): PermissionAction => {
  switch (String(method ?? "GET").toUpperCase()) {
    case "POST":
      return "create";
    case "PATCH":
    case "PUT":
      return "edit";
    case "DELETE":
      return "delete";
    default:
      return "view";
  }
};

/** True when the dispatcher may do `action` on any one of `pages`. */
export const dispatcherCan = async (
  userId: string,
  pages: readonly string[],
  action: PermissionAction,
): Promise<boolean> => {
  const allowed = await getDispatcherAllowedSet(userId);
  return pages.some(
    (page) =>
      hasPermission(allowed, page, action) ||
      // The Fleet page covers Fleet Details.
      (page === "/fleet/:id" && hasPermission(allowed, "/fleet", action)),
  );
};

const guard = (pages: Pages, fixedAction?: PermissionAction): RequestHandler =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user || req.user.role !== USER_ROLES.DISPATCHER) {
        return next();
      }
      const action = fixedAction ?? actionForMethod(req.method);
      if (!(await dispatcherCan(String(req.user.id), pages, action))) {
        return res.status(StatusCodes.FORBIDDEN).json({
          success: false,
          code: "DISPATCHER_ROUTE_DENIED",
          message: `Access denied: ${action} on ${pages.join(" or ")}`,
        });
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };

/**
 * QA-17: a dispatcher passes when they may do the request's action (from the
 * HTTP method) on any one of the given dashboard pages. Other roles pass;
 * auth() already decided who may call the route.
 */
const checkDispatcherRoute = (...pages: Pages) => guard(pages);

/** Same check with a named action (export, a POST that only reads, …). */
export const requireDispatcherAction = (action: PermissionAction, ...pages: Pages) =>
  guard(pages, action);

export default checkDispatcherRoute;
