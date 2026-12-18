/**
 * QA-18: one email = one account. An account has its main `role` (rider,
 * driver, staff) and may also hold `extraRoles` (today only DISPATCHER, i.e.
 * dashboard access for an existing rider or driver). The access token says
 * which of these roles the session acts as; the server checks the account
 * still holds it on every request.
 */
import { USER_ROLES } from "../../../enums/user";

type RoleHolder = { role?: string | null; extraRoles?: readonly string[] | null };

/** Roles that open the admin dashboard. */
export const DASHBOARD_ROLES: readonly string[] = [USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER];

/** Roles that may be added on top of the main one. */
export const EXTRA_ROLES: readonly string[] = [USER_ROLES.DISPATCHER];

export const rolesOf = (user: RoleHolder | null | undefined): string[] => {
  if (!user) return [];
  const roles = user.role ? [user.role] : [];
  for (const r of user.extraRoles ?? []) if (!roles.includes(r)) roles.push(r);
  return roles;
};

export const holdsRole = (user: RoleHolder | null | undefined, role: unknown): boolean =>
  typeof role === "string" && rolesOf(user).includes(role);

/** The dashboard role a sign-in to the dashboard acts as, or null. */
export const dashboardRoleOf = (user: RoleHolder | null | undefined): string | null =>
  DASHBOARD_ROLES.find((r) => holdsRole(user, r)) ?? null;

/** Mongo filter: accounts holding `role` as main or extra role. */
export const holdsRoleFilter = (role: USER_ROLES) => ({
  $or: [{ role }, { extraRoles: role }],
});
