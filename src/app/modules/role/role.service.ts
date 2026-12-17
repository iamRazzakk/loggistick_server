/** QA-17: staff roles (create, edit, disable, delete) and their audit trail. */
import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { invalidateDispatcherPermissions } from "../../../helpers/dispatcherRouteCache";
import { assertCanGrant } from "../../../helpers/permissionGrant";
import {
  BOOKING_SPECIAL_ACTIONS,
  DISPATCHER_FRONTEND_ROUTES,
  PERMISSION_ACTIONS,
  findInvalidPermissions,
} from "../../../util/permissionRouteList";
import { SystemLogServices } from "../systemLog";
import { User } from "../user";
import { ROLE_TEMPLATES } from "./role.defaults";
import { IRole } from "./role.interface";
import { Role } from "./role.model";

const nameKeyOf = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");

/** Creates the default templates that are missing. Edited ones are kept. */
export const ensureDefaultRoles = async () => {
  const existing = new Set(
    (await Role.find({ templateKey: { $ne: null } }).select("templateKey").lean()).map(
      (r) => r.templateKey,
    ),
  );
  for (const t of ROLE_TEMPLATES) {
    if (existing.has(t.templateKey)) continue;
    try {
      await Role.create({
        name: t.name,
        nameKey: nameKeyOf(t.name),
        description: t.description,
        permissions: t.permissions,
        templateKey: t.templateKey,
        isActive: true,
      });
    } catch (err: any) {
      // A custom role already uses the name, or another request seeded it.
      if (err?.code !== 11000) throw err;
    }
  }
};

const cleanPermissions = (permissions: string[]) => {
  const unique = [...new Set(permissions.map((p) => p.trim()))];
  const invalid = findInvalidPermissions(unique);
  if (invalid.length) {
    throw new ApiError(StatusCodes.BAD_REQUEST, `Invalid permissions: ${invalid.join(", ")}`);
  }
  return unique.sort();
};

const assertNotOwnRole = async (actor: JwtPayload, roleId: string) => {
  if (actor?.role === USER_ROLES.SUPER_ADMIN) return;
  const me = await User.findById(actor?.id).select("roleId").lean();
  if (me && String((me as { roleId?: unknown }).roleId ?? "") === roleId) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You can't change the role you hold yourself.");
  }
};

const audit = (
  actor: JwtPayload,
  action: "CREATE" | "UPDATE" | "DELETE",
  role: Pick<IRole, "name"> & { _id?: unknown },
  description: string,
  changes: { field: string; before: unknown; after: unknown }[] = [],
) =>
  SystemLogServices.createSystemLogIntoDB({
    actor,
    action,
    module: "roles",
    entityType: "Role",
    entityId: String(role._id),
    description,
    changes,
  });

export const getRolesFromDB = async () => {
  await ensureDefaultRoles();
  const [roles, counts] = await Promise.all([
    Role.find().sort({ isActive: -1, name: 1 }).lean(),
    User.aggregate<{ _id: Types.ObjectId; count: number }>([
      { $match: { roleId: { $ne: null } } },
      { $group: { _id: "$roleId", count: { $sum: 1 } } },
    ]),
  ]);
  const byRole = new Map(counts.map((c) => [String(c._id), c.count]));
  return roles.map((r) => ({ ...r, userCount: byRole.get(String(r._id)) ?? 0 }));
};

/** Pages and actions the role editor offers. */
export const getPermissionCatalog = () => ({
  pages: DISPATCHER_FRONTEND_ROUTES,
  actions: PERMISSION_ACTIONS,
  bookingActions: BOOKING_SPECIAL_ACTIONS,
});

export const createRoleIntoDB = async (
  payload: { name: string; description?: string; permissions: string[]; isActive?: boolean },
  actor: JwtPayload,
) => {
  const permissions = cleanPermissions(payload.permissions);
  await assertCanGrant(actor, permissions);
  const nameKey = nameKeyOf(payload.name);
  if (await Role.exists({ nameKey })) {
    throw new ApiError(StatusCodes.CONFLICT, "A role with this name already exists.");
  }
  const role = await Role.create({
    name: payload.name.trim(),
    nameKey,
    description: payload.description,
    permissions,
    isActive: payload.isActive ?? true,
    createdBy: actor?.id,
  });
  await audit(actor, "CREATE", role, `Role "${role.name}" created`, [
    { field: "permissions", before: [], after: permissions },
  ]);
  return role;
};

export const updateRoleIntoDB = async (
  id: string,
  payload: { name?: string; description?: string; permissions?: string[]; isActive?: boolean },
  actor: JwtPayload,
) => {
  if (!Types.ObjectId.isValid(id)) throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid role id");
  const role = await Role.findById(id);
  if (!role) throw new ApiError(StatusCodes.NOT_FOUND, "Role not found");
  await assertNotOwnRole(actor, id);

  const changes: { field: string; before: unknown; after: unknown }[] = [];
  if (payload.permissions) {
    const next = cleanPermissions(payload.permissions);
    // Only what is added has to be within the actor's own permissions.
    const added = next.filter((p) => !role.permissions.includes(p));
    await assertCanGrant(actor, added);
    if (next.join("|") !== [...role.permissions].sort().join("|")) {
      changes.push({ field: "permissions", before: [...role.permissions], after: next });
      role.permissions = next;
    }
  }
  if (payload.name && payload.name.trim() !== role.name) {
    const nameKey = nameKeyOf(payload.name);
    if (await Role.exists({ nameKey, _id: { $ne: role._id } })) {
      throw new ApiError(StatusCodes.CONFLICT, "A role with this name already exists.");
    }
    changes.push({ field: "name", before: role.name, after: payload.name.trim() });
    role.name = payload.name.trim();
    role.nameKey = nameKey;
  }
  if (payload.description !== undefined && payload.description !== role.description) {
    changes.push({ field: "description", before: role.description, after: payload.description });
    role.description = payload.description;
  }
  if (payload.isActive !== undefined && payload.isActive !== role.isActive) {
    changes.push({ field: "isActive", before: role.isActive, after: payload.isActive });
    role.isActive = payload.isActive;
  }
  if (!changes.length) return role;

  role.updatedBy = actor?.id;
  await role.save();
  // Everyone holding the role gets the new permissions on their next request.
  invalidateDispatcherPermissions();
  await audit(actor, "UPDATE", role, `Role "${role.name}" updated`, changes);
  return role;
};

export const deleteRoleFromDB = async (id: string, actor: JwtPayload) => {
  if (!Types.ObjectId.isValid(id)) throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid role id");
  const role = await Role.findById(id);
  if (!role) throw new ApiError(StatusCodes.NOT_FOUND, "Role not found");
  await assertNotOwnRole(actor, id);
  const inUse = await User.countDocuments({ roleId: role._id });
  if (inUse) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `${inUse} user(s) still have this role. Give them another role first, or disable it.`,
    );
  }
  await role.deleteOne();
  await audit(actor, "DELETE", role, `Role "${role.name}" deleted`, [
    { field: "permissions", before: role.permissions, after: [] },
  ]);
  return { _id: role._id };
};

export const RoleServices = {
  getRolesFromDB,
  getPermissionCatalog,
  createRoleIntoDB,
  updateRoleIntoDB,
  deleteRoleFromDB,
};
