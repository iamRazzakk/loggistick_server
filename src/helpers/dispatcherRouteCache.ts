import { User } from "../app/modules/user";
import { Role } from "../app/modules/role";
import { invalidateDataScope } from "./dataScope";

/**
 * A staff user's effective dashboard permissions (QA-17): the assigned role's
 * permissions, or the old per-user page list for users without a role. A
 * disabled or deleted role grants nothing.
 *
 * Cached briefly per process so every API call doesn't hit the database;
 * changes made here clear the cache at once, other processes catch up
 * within CACHE_TTL_MS.
 */
const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { at: number; set: Set<string> }>();

export const resolveDispatcherPermissions = async (
  userId: string,
): Promise<string[]> => {
  const user = await User.findById(userId).select("accessScope roleId").lean();
  if (!user) return [];
  const roleId = (user as { roleId?: unknown }).roleId;
  if (roleId) {
    const role = await Role.findById(roleId).select("permissions isActive").lean();
    return role?.isActive ? (role.permissions ?? []) : [];
  }
  return user.accessScope ?? [];
};

export const getDispatcherAllowedSet = async (
  userId: string,
): Promise<Set<string>> => {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.set;
  const set = new Set(await resolveDispatcherPermissions(userId));
  cache.set(userId, { at: Date.now(), set });
  return set;
};

/** Forget one user's permissions, or everyone's (a role changed). */
export const invalidateDispatcherPermissions = (userId?: string): void => {
  if (userId) cache.delete(userId);
  else cache.clear();
  // A user's access change can include their data scope (QA-17).
  invalidateDataScope(userId);
};

/** Kept for callers that changed a user's access: re-read on next request. */
export const setDispatcherRoutes = (userId: string, _routes?: string[]): void => {
  invalidateDispatcherPermissions(userId);
};
