import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../errors/ApiErrors";
import { USER_ROLES } from "../enums/user";
import { getDispatcherAllowedSet } from "./dispatcherRouteCache";
import {
  PermissionAction,
  hasPermission,
  splitPermission,
} from "../util/permissionRouteList";

/**
 * QA-17: a dispatcher can't hand out what they don't have (no privilege
 * escalation through roles or page lists). Super Admin may grant anything.
 */
export const assertCanGrant = async (actor: JwtPayload, permissions: string[]) => {
  if (actor?.role === USER_ROLES.SUPER_ADMIN) return;
  const own = await getDispatcherAllowedSet(String(actor?.id));
  const missing = permissions.filter((p) => {
    const [page, action] = splitPermission(p);
    // A whole page: only someone with the whole page may give it.
    if (action === null) return !own.has(page);
    return !hasPermission(own, page, action as PermissionAction);
  });
  if (missing.length) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      `You can't grant permissions you don't have: ${missing.join(", ")}`,
    );
  }
};
