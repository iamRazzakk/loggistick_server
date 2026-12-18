/**
 * Dashboard staff accounts (role DISPATCHER, or a rider/driver who also holds
 * DISPATCHER as an extra role, QA-18) and their role or page list (QA-17).
 */
import { IUser } from "./user.interface";
import { JwtPayload } from "jsonwebtoken";
import { User } from "./user.model";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import {
  INVITE_TTL_HOURS,
  SetupLinkTarget,
  sendAccountSetupLink,
  sendDashboardAccessNotice,
  unusablePassword,
} from "./user.invite";
import { dashboardRoleOf, holdsRoleFilter } from "./user.roles";
import { USER_ROLES } from "../../../enums/user";
import {
  resolveDispatcherPermissions,
  setDispatcherRoutes,
} from "../../../helpers/dispatcherRouteCache";
import { assertCanGrant } from "../../../helpers/permissionGrant";
import {
  findInvalidDispatcherRoutes,
  pagesOfPermissions,
} from "../../../util/permissionRouteList";
import { Types } from "mongoose";
import { Role } from "../role";
import { SystemLogServices } from "../systemLog";
import QueryBuilder from "../../builder/queryBuilder";
import { DISPATCHER_HIDDEN_FIELDS, safeListQuery } from "./user.query";

const normalizeAllowedRoutes = (routes: string[] | undefined): string[] => {
  if (!routes) {
    return [];
  }

  const unique = [
    ...new Set(
      routes.map((route) => {
        const trimmed = route.trim();
        return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
      }),
    ),
  ];

  const invalid = findInvalidDispatcherRoutes(unique);
  if (invalid.length) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Invalid dispatcher routes: ${invalid.join(", ")}`,
    );
  }
  return unique;
};

// dispatcher list
export const getAllDispatchersFromDB = async (
  query: Record<string, any>,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  // In $and: search() sets its own $or, which must not replace this one.
  const base = { $and: [holdsRoleFilter(USER_ROLES.DISPATCHER)] };
  const qb = new QueryBuilder(
    User.find(base)
      .select(DISPATCHER_HIDDEN_FIELDS)
      .populate("roleId", "name isActive permissions"),
    safeListQuery(query, ["isBanned"]),
  )
    .filter()
    .sort()
    .search(["firstName", "lastName", "middleName", "email", "contact"]);
  // ?role=SUPER_ADMIN must not turn this into a list of admins.
  qb.modelQuery = qb.modelQuery.where(base);
  qb.paginate();
  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};

// A dispatcher can only hand out pages they have themselves.
const assertScopeWithinActor = (actor: JwtPayload, routes: string[]) =>
  assertCanGrant(actor, routes);

/** An active role the actor may hand out (QA-17). */
const loadGrantableRole = async (roleId: unknown, actor: JwtPayload) => {
  if (!Types.ObjectId.isValid(String(roleId))) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid role id");
  }
  const role = await Role.findById(String(roleId)).lean();
  if (!role) throw new ApiError(StatusCodes.NOT_FOUND, "Role not found");
  if (!role.isActive) throw new ApiError(StatusCodes.BAD_REQUEST, "This role is disabled.");
  await assertCanGrant(actor, role.permissions ?? []);
  return role;
};

/**
 * What a staff user can do, for the dashboard: `permissions` (role or page
 * list) and `accessScope` = the pages they can open (menu, page guard).
 */
export const getStaffAccessFromDB = async (userId: string) => {
  const permissions = await resolveDispatcherPermissions(userId);
  return { permissions, accessScope: pagesOfPermissions(permissions) };
};

/** What the dashboard gets back: never the password hash. */
const publicDispatcher = (user: any) => ({
  _id: user._id,
  firstName: user.firstName,
  lastName: user.lastName,
  middleName: user.middleName,
  email: user.email,
  contact: user.contact,
  role: user.role,
  extraRoles: user.extraRoles ?? [],
  roleId: user.roleId ?? null,
  accessScope: user.accessScope,
});

const APP_ACCOUNT_LABEL: Record<string, string> = {
  [USER_ROLES.DRIVER]: "driver",
  [USER_ROLES.USER]: "rider",
};

/**
 * QA-18: the email already has a rider or driver account. Same account, same
 * password; DISPATCHER is added as an extra role with the chosen access. The
 * app account, trips and history are not touched.
 */
const grantDashboardAccess = async (
  account: { _id: unknown; email?: string; role?: string },
  access: { roleId: Types.ObjectId | null; roleName: string | null; accessScope: string[] },
  actor: JwtPayload,
) => {
  const updated = await User.findByIdAndUpdate(
    account._id,
    {
      $addToSet: { extraRoles: USER_ROLES.DISPATCHER },
      roleId: access.roleId,
      accessScope: access.accessScope,
    },
    { new: true },
  ).select("firstName lastName middleName email contact role extraRoles roleId accessScope");
  if (!updated) throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");
  setDispatcherRoutes(String(account._id));
  await SystemLogServices.createSystemLogIntoDB({
    actor,
    action: "UPDATE",
    module: "users",
    entityType: "User",
    entityId: String(account._id),
    description: `Dashboard access given to existing ${APP_ACCOUNT_LABEL[account.role ?? ""] ?? "app"} account ${account.email}`,
    changes: [
      { field: "extraRoles", before: [], after: [USER_ROLES.DISPATCHER] },
      { field: "role", before: null, after: access.roleName },
      { field: "accessScope", before: [], after: access.accessScope },
    ],
  });
  await sendDashboardAccessNotice(updated, access.roleName || "Dispatcher");
  return publicDispatcher(updated);
};

export const createDispatcherAsAdminIntoDB = async (
  payload: Partial<IUser> & { assignExisting?: boolean },
  actor: JwtPayload,
) => {
  // QA-17: a role, or (old way) a list of pages.
  const role = payload.roleId ? await loadGrantableRole(payload.roleId, actor) : null;
  if (!role && !payload.accessScope) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Choose a role or the pages this user may open.");
  }
  const accessScope = role ? [] : normalizeAllowedRoutes(payload.accessScope);
  if (!role) await assertScopeWithinActor(actor, accessScope);

  // QA-18: one email = one account. If the email is a rider or driver, offer
  // (and with assignExisting, do) dashboard access on that same account.
  const existing = await User.findOne({
    email: String(payload.email ?? "").trim().toLowerCase(),
  })
    .select("email role extraRoles isBanned")
    .lean();
  if (existing) {
    if (dashboardRoleOf(existing)) {
      throw new ApiError(StatusCodes.CONFLICT, "This email already has dashboard access.");
    }
    const label = APP_ACCOUNT_LABEL[existing.role] ?? "app";
    if (payload.assignExisting !== true) {
      const err = new ApiError(
        StatusCodes.CONFLICT,
        `This email belongs to an existing ${label} account. You can give that account dashboard access instead.`,
      );
      err.code = "EMAIL_HAS_APP_ACCOUNT";
      throw err;
    }
    if (existing.isBanned) {
      throw new ApiError(StatusCodes.BAD_REQUEST, "This account is suspended.");
    }
    return grantDashboardAccess(
      existing,
      { roleId: (role?._id as Types.ObjectId) ?? null, roleName: role?.name ?? null, accessScope },
      actor,
    );
  }

  const result = await User.create({
    firstName: payload.firstName,
    lastName: payload.lastName,
    // The title shown on the dashboard; the role name when none is typed.
    middleName: payload.middleName?.trim() || role?.name,
    email: payload.email,
    // QA-19: nobody chooses or sees this password. The user sets their own
    // from the invitation link; a password sent in the request is ignored.
    password: unusablePassword(),
    accessScope,
    roleId: role?._id ?? null,
    verified: true,
    contact: payload.contact,
    dateOfBirth: new Date(),
    role: USER_ROLES.DISPATCHER,
  });
  setDispatcherRoutes(result._id.toString(), accessScope);
  await SystemLogServices.createSystemLogIntoDB({
    actor,
    action: "CREATE",
    module: "users",
    entityType: "User",
    entityId: String(result._id),
    description: `Dashboard user ${result.email} invited`,
    changes: [
      { field: "role", before: null, after: role?.name ?? null },
      { field: "accessScope", before: [], after: accessScope },
    ],
  });
  await sendAccountSetupLink(result, "dashboard");

  return publicDispatcher(result);
};

/** New invitation link (the old one stops working). */
export const resendDispatcherInviteIntoDB = async (dispatcherId: string, actor: JwtPayload) => {
  const dispatcher = await User.findOne({
    _id: dispatcherId,
    ...holdsRoleFilter(USER_ROLES.DISPATCHER),
  })
    .select("email firstName lastName middleName isBanned")
    .lean();
  if (!dispatcher) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Dispatcher doesn't exist!");
  }
  if (dispatcher.isBanned) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "This account is suspended.");
  }
  await sendAccountSetupLink(dispatcher as SetupLinkTarget, "dashboard");
  await SystemLogServices.createSystemLogIntoDB({
    actor,
    action: "UPDATE",
    module: "users",
    entityType: "User",
    entityId: String(dispatcherId),
    description: `Invitation sent again to ${dispatcher.email}`,
    // Never the link or its token.
    changes: [{ field: "invitation", before: null, after: "sent again" }],
  });
  return { email: dispatcher.email, expiresInHours: INVITE_TTL_HOURS };
};

/** Old endpoint: set a page list (clears any role). */
export const updateDispatcherRoutesIntoDB = (
  dispatcherId: string,
  accessScope: string[],
  actor: JwtPayload,
) => updateDispatcherAccessIntoDB(dispatcherId, { roleId: null, accessScope }, actor);

/**
 * QA-17: give a staff user a role (roleId) or, the old way, a page list
 * (roleId null + accessScope). Nobody changes their own access; a dispatcher
 * can only hand out what they have. Logged in the system log with before /
 * after; the user's next request uses the new permissions.
 */
export const updateDispatcherAccessIntoDB = async (
  dispatcherId: string,
  payload: { roleId?: string | null; accessScope?: string[] },
  actor: JwtPayload,
) => {
  if (String(actor?.id) === String(dispatcherId)) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You can't change your own access.");
  }
  const existing = await User.findOne({
    _id: dispatcherId,
    ...holdsRoleFilter(USER_ROLES.DISPATCHER),
  })
    .select("email roleId accessScope")
    .populate("roleId", "name")
    .lean();
  if (!existing) throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");

  let update: { roleId: Types.ObjectId | null; accessScope: string[] };
  let roleName: string | null = null;
  if (payload.roleId) {
    const role = await loadGrantableRole(payload.roleId, actor);
    update = { roleId: role._id as Types.ObjectId, accessScope: [] };
    roleName = role.name;
  } else {
    if (!payload.accessScope) {
      throw new ApiError(StatusCodes.BAD_REQUEST, "Choose a role or the pages this user may open.");
    }
    const routes = normalizeAllowedRoutes(payload.accessScope);
    await assertScopeWithinActor(actor, routes);
    update = { roleId: null, accessScope: routes };
  }

  const updated = await User.findOneAndUpdate(
    { _id: dispatcherId, ...holdsRoleFilter(USER_ROLES.DISPATCHER) },
    update,
    { new: true },
  ).select("firstName lastName middleName email role roleId accessScope");
  setDispatcherRoutes(dispatcherId);

  const before = existing as { roleId?: { name?: string } | null; accessScope?: string[] };
  await SystemLogServices.createSystemLogIntoDB({
    actor,
    action: "UPDATE",
    module: "users",
    entityType: "User",
    entityId: String(dispatcherId),
    description: `Access changed for ${existing.email}`,
    changes: [
      { field: "role", before: before.roleId?.name ?? null, after: roleName },
      { field: "accessScope", before: before.accessScope ?? [], after: update.accessScope },
    ],
  });
  return updated;
};

/**
 * QA-18: take dashboard access away from a rider/driver who also had it. The
 * account, its app role, trips and history stay; their dashboard session
 * stops on its next request. (A dashboard-only account is suspended instead.)
 */
export const removeDashboardAccessFromDB = async (userId: string, actor: JwtPayload) => {
  if (String(actor?.id) === String(userId)) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You can't change your own access.");
  }
  const existing = await User.findOne({ _id: userId, extraRoles: USER_ROLES.DISPATCHER })
    .select("email role roleId accessScope")
    .populate("roleId", "name")
    .lean();
  if (!existing) {
    throw new ApiError(
      StatusCodes.NOT_FOUND,
      "This user has no added dashboard access to remove.",
    );
  }
  await User.updateOne(
    { _id: userId },
    { $pull: { extraRoles: USER_ROLES.DISPATCHER }, roleId: null, accessScope: [] },
  );
  setDispatcherRoutes(userId);
  const before = existing as { roleId?: { name?: string } | null; accessScope?: string[] };
  await SystemLogServices.createSystemLogIntoDB({
    actor,
    action: "UPDATE",
    module: "users",
    entityType: "User",
    entityId: String(userId),
    description: `Dashboard access removed from ${existing.email} (app account kept)`,
    changes: [
      { field: "extraRoles", before: [USER_ROLES.DISPATCHER], after: [] },
      { field: "role", before: before.roleId?.name ?? null, after: null },
      { field: "accessScope", before: before.accessScope ?? [], after: [] },
    ],
  });
  return { _id: userId, email: existing.email };
};
