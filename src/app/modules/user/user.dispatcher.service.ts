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
  IDataScopeSetting,
  assertCanGrantDataScope,
  getDataScope,
  normalizeDataScopeSetting,
} from "../../../helpers/dataScope";
import { County } from "../serviceAndTariff";
import { Payers } from "../serviceAndTariff";
import { staffVisibilityFilter } from "./user.scope";

export { staffVisibilityFilter };
import {
  findInvalidDispatcherRoutes,
  pagesOfPermissions,
} from "../../../util/permissionRouteList";
import { Types } from "mongoose";
import { Role } from "../role";
import { SystemLogServices } from "../systemLog";
import QueryBuilder from "../../builder/queryBuilder";
import { DISPATCHER_HIDDEN_FIELDS, safeListQuery } from "./user.query";
import { ResetToken } from "../resetToken";
import {
  INVITE_STATUSES,
  InviteLog,
  OPEN_INVITE_STATUSES,
  displayInviteStatus,
  markInvitesRevoked,
} from "./user.inviteLog";
import { notify } from "../notify";

/**
 * QA-14 N-13: the person and the admins hear that dashboard access changed.
 * `changes` is a short text (role / page count / data scope names), no secrets.
 */
const notifyAccessChanged = (
  user: { _id?: unknown; firstName?: string; lastName?: string; email?: string } | null | undefined,
  userId: unknown,
  changes: string,
  actor: JwtPayload,
) => {
  const name =
    [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || user?.email || "";
  void notify("account.role_changed", {
    userId,
    entityType: "user",
    entityId: userId,
    actorId: actor?.id,
    vars: { name, changes },
    dedupeKey: `account.role_changed:${String(userId)}:${Date.now()}`,
  });
};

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
  actor?: JwtPayload,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  // In $and: search() sets its own $or, which must not replace this one.
  const visible = await staffVisibilityFilter(actor);
  const base = {
    $and: [
      holdsRoleFilter(USER_ROLES.DISPATCHER),
      ...(Object.keys(visible).length ? [visible] : []),
    ],
  };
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

/** Check a requested data scope: real ids, not wider than the actor's own. */
const grantableDataScope = async (
  input: IDataScopeSetting | undefined,
  actor: JwtPayload,
): Promise<IDataScopeSetting> => {
  const setting = normalizeDataScopeSetting(input);
  if (setting.all) {
    // Only someone who sees everything may give "all data".
    if (actor?.role !== USER_ROLES.SUPER_ADMIN && (await getDataScope(actor))) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "You can't give access to data outside your own data scope.",
      );
    }
    return setting;
  }
  const [counties, payers] = await Promise.all([
    setting.countyIds!.length ? County.countDocuments({ _id: { $in: setting.countyIds } }) : 0,
    setting.payerIds!.length ? Payers.countDocuments({ _id: { $in: setting.payerIds } }) : 0,
  ]);
  if (counties !== setting.countyIds!.length || payers !== setting.payerIds!.length) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Unknown organization or Funding Source in the data scope.");
  }
  await assertCanGrantDataScope(actor, setting);
  return setting;
};

/** A scoped inviter's own stored scope (their invitees start there); undefined = all data. */
const defaultDataScopeFor = async (actor: JwtPayload): Promise<IDataScopeSetting | undefined> => {
  if (!(await getDataScope(actor))) return undefined;
  const me = await User.findById(String(actor.id)).select("dataScope").lean();
  return (me as { dataScope?: IDataScopeSetting } | null)?.dataScope;
};

/** Short text for the system log: "all data" or the ids. */
const describeDataScope = (setting?: IDataScopeSetting | null) =>
  !setting || setting.all !== false
    ? "all data"
    : {
        organizations: (setting.payerIds ?? []).map(String),
        fundingSources: (setting.countyIds ?? []).map(String),
        privatePay: Boolean(setting.includePrivatePay),
      };

/** Invite audit text: "All data" or the organization / Funding Source names. */
export const dataScopeLabel = async (setting?: IDataScopeSetting | null): Promise<string> => {
  if (!setting || setting.all !== false) return "All data";
  const [payers, counties] = await Promise.all([
    setting.payerIds?.length
      ? Payers.find({ _id: { $in: setting.payerIds } }).select("name").lean<{ name?: string }[]>()
      : [],
    setting.countyIds?.length
      ? County.find({ _id: { $in: setting.countyIds } }).select("name").lean<{ name?: string }[]>()
      : [],
  ]);
  const parts = [
    payers.length ? `Organizations: ${payers.map((p) => p.name).join(", ")}` : "",
    counties.length ? `Funding Sources: ${counties.map((c) => c.name).join(", ")}` : "",
    setting.includePrivatePay ? "Private pay" : "",
  ].filter(Boolean);
  return parts.join("; ") || "No data";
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
  const scope = await getDataScope({ id: userId, role: USER_ROLES.DISPATCHER });
  return {
    permissions,
    accessScope: pagesOfPermissions(permissions),
    // QA-17: null = all data; otherwise the Funding Sources this user sees.
    dataScope: scope
      ? { countyIds: scope.countyIds.map(String), includePrivatePay: scope.includePrivatePay }
      : null,
  };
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
  dataScope: user.dataScope ?? { all: true, payerIds: [], countyIds: [], includePrivatePay: false },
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
  access: {
    roleId: Types.ObjectId | null;
    roleName: string | null;
    accessScope: string[];
    dataScope: IDataScopeSetting;
  },
  actor: JwtPayload,
) => {
  const updated = await User.findByIdAndUpdate(
    account._id,
    {
      $addToSet: { extraRoles: USER_ROLES.DISPATCHER },
      roleId: access.roleId,
      accessScope: access.accessScope,
      dataScope: access.dataScope,
    },
    { returnDocument: "after" },
  ).select("firstName lastName middleName email contact role extraRoles roleId accessScope dataScope");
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
      { field: "dataScope", before: null, after: describeDataScope(access.dataScope) },
    ],
  });
  await sendDashboardAccessNotice(updated, access.roleName || "Dispatcher");
  notifyAccessChanged(
    updated,
    account._id,
    `dashboard access given (${access.roleName || `${access.accessScope.length} page(s)`}; data: ${await dataScopeLabel(access.dataScope)})`,
    actor,
  );
  return publicDispatcher(updated);
};

export const createDispatcherAsAdminIntoDB = async (
  payload: Partial<IUser> & { assignExisting?: boolean; dataScope?: IDataScopeSetting },
  actor: JwtPayload,
) => {
  // QA-17: a role, or (old way) a list of pages.
  const role = payload.roleId ? await loadGrantableRole(payload.roleId, actor) : null;
  if (!role && !payload.accessScope) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Choose a role or the pages this user may open.");
  }
  const accessScope = role ? [] : normalizeAllowedRoutes(payload.accessScope);
  if (!role) await assertScopeWithinActor(actor, accessScope);
  // QA-17: a scoped user's invitees default to the inviter's own scope.
  const dataScope = await grantableDataScope(
    payload.dataScope ?? (await defaultDataScopeFor(actor)),
    actor,
  );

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
      {
        roleId: (role?._id as Types.ObjectId) ?? null,
        roleName: role?.name ?? null,
        accessScope,
        dataScope,
      },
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
    dataScope,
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
      { field: "dataScope", before: null, after: describeDataScope(dataScope) },
    ],
  });
  await sendAccountSetupLink(result, "dashboard", {
    sentBy: actor,
    roleLabel: role?.name ?? result.middleName ?? "Dispatcher",
    dataScopeLabel: await dataScopeLabel(dataScope),
  });

  return publicDispatcher(result);
};

/** New invitation link (the old one stops working). */
export const resendDispatcherInviteIntoDB = async (dispatcherId: string, actor: JwtPayload) => {
  const dispatcher = await User.findOne({
    $and: [{ _id: dispatcherId }, await staffVisibilityFilter(actor)],
    ...holdsRoleFilter(USER_ROLES.DISPATCHER),
  })
    .select("email firstName lastName middleName isBanned dataScope")
    .lean();
  if (!dispatcher) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Dispatcher doesn't exist!");
  }
  if (dispatcher.isBanned) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "This account is suspended.");
  }
  await sendAccountSetupLink(dispatcher as SetupLinkTarget, "dashboard", {
    sentBy: actor,
    dataScopeLabel: await dataScopeLabel(dispatcher.dataScope as IDataScopeSetting | undefined),
  });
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

/**
 * Phase 3: take an invitation back. The set-password link stops working at
 * once; the account stays (send a new invite later, or remove its access).
 */
export const revokeDispatcherInviteIntoDB = async (dispatcherId: string, actor: JwtPayload) => {
  const dispatcher = await User.findOne({
    $and: [{ _id: dispatcherId }, await staffVisibilityFilter(actor)],
    ...holdsRoleFilter(USER_ROLES.DISPATCHER),
  })
    .select("email")
    .lean();
  if (!dispatcher) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Dispatcher doesn't exist!");
  }
  const open = await InviteLog.countDocuments({
    user: dispatcher._id,
    status: { $in: OPEN_INVITE_STATUSES },
    expiresAt: { $gt: new Date() },
  });
  if (!open) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "This user has no open invitation.");
  }
  await ResetToken.deleteMany({ user: dispatcher._id });
  const revoked = await markInvitesRevoked(dispatcher._id, actor);
  await SystemLogServices.createSystemLogIntoDB({
    actor,
    action: "UPDATE",
    module: "users",
    entityType: "User",
    entityId: String(dispatcher._id),
    description: `Invitation to ${dispatcher.email} revoked`,
    changes: [{ field: "invitation", before: "open", after: "revoked" }],
  });
  return { email: dispatcher.email, revoked };
};

/**
 * Phase 3 invite audit: newest first. Query: userId, status (incl. "expired"),
 * kind, page, limit (≤ 100). Staff limited to some data see invitations of the
 * staff they can see, and the ones they sent.
 */
export const getInviteLogsFromDB = async (query: Record<string, unknown>, actor: JwtPayload) => {
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit)) || 20));
  const and: Record<string, unknown>[] = [];

  if (typeof query.userId === "string" && Types.ObjectId.isValid(query.userId)) {
    and.push({ user: new Types.ObjectId(query.userId) });
  }
  if (typeof query.kind === "string" && ["dashboard", "rider", "driver"].includes(query.kind)) {
    and.push({ kind: query.kind });
  }
  const status = typeof query.status === "string" ? query.status : "";
  if (status === "expired") {
    and.push({ status: { $in: OPEN_INVITE_STATUSES }, expiresAt: { $lte: new Date() } });
  } else if ((INVITE_STATUSES as readonly string[]).includes(status)) {
    and.push({ status });
    if (OPEN_INVITE_STATUSES.includes(status as never)) and.push({ expiresAt: { $gt: new Date() } });
  }

  const visible = await staffVisibilityFilter(actor);
  if (Object.keys(visible).length) {
    const staffIds = await User.distinct("_id", { $and: [visible, holdsRoleFilter(USER_ROLES.DISPATCHER)] });
    and.push({ $or: [{ user: { $in: staffIds }, kind: "dashboard" }, { sentBy: new Types.ObjectId(String(actor.id)) }] });
  }

  const filter = and.length ? { $and: and } : {};
  const [rows, total] = await Promise.all([
    InviteLog.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select("-emailJobId")
      .lean(),
    InviteLog.countDocuments(filter),
  ]);
  const now = new Date();
  return {
    meta: { page, limit, total, totalPage: Math.max(1, Math.ceil(total / limit)) },
    data: rows.map((row) => ({ ...row, status: displayInviteStatus(row, now) })),
  };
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
  payload: { roleId?: string | null; accessScope?: string[]; dataScope?: IDataScopeSetting },
  actor: JwtPayload,
) => {
  if (String(actor?.id) === String(dispatcherId)) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You can't change your own access.");
  }
  // QA-17: a scoped user can't reach staff outside their data scope (404, like a missing user).
  const existing = await User.findOne({
    $and: [{ _id: dispatcherId }, await staffVisibilityFilter(actor)],
    ...holdsRoleFilter(USER_ROLES.DISPATCHER),
  })
    .select("email roleId accessScope dataScope")
    .populate("roleId", "name")
    .lean();
  if (!existing) throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");

  let update: {
    roleId: Types.ObjectId | null;
    accessScope: string[];
    dataScope?: IDataScopeSetting;
  };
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
  // Data scope is optional here: left out, it stays as it is.
  if (payload.dataScope !== undefined) {
    update.dataScope = await grantableDataScope(payload.dataScope, actor);
  }

  const updated = await User.findOneAndUpdate(
    { _id: dispatcherId, ...holdsRoleFilter(USER_ROLES.DISPATCHER) },
    update,
    { returnDocument: "after" },
  ).select("firstName lastName middleName email role roleId accessScope dataScope");
  setDispatcherRoutes(dispatcherId);

  const before = existing as {
    roleId?: { name?: string } | null;
    accessScope?: string[];
    dataScope?: IDataScopeSetting;
  };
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
      ...(update.dataScope
        ? [
            {
              field: "dataScope",
              before: describeDataScope(before.dataScope),
              after: describeDataScope(update.dataScope),
            },
          ]
        : []),
    ],
  });
  const changeParts = [
    roleName ? `role set to ${roleName}` : `page access set (${update.accessScope.length} page(s))`,
    update.dataScope ? `data: ${await dataScopeLabel(update.dataScope)}` : "",
  ].filter(Boolean);
  notifyAccessChanged(updated, dispatcherId, changeParts.join("; "), actor);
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
  const existing = await User.findOne({
    $and: [{ _id: userId }, await staffVisibilityFilter(actor)],
    extraRoles: USER_ROLES.DISPATCHER,
  })
    .select("email firstName lastName role roleId accessScope")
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
  notifyAccessChanged(existing, userId, "dashboard access removed (app account kept)", actor);
  return { _id: userId, email: existing.email };
};
