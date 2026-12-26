export const DISPATCHER_FRONTEND_ROUTES = [
  "/dashboard",
  "/operations",
  "/bookings",
  // Step 8 "Fare & Payment" of the manual booking form.
  "/bookings/fare-payment",
  "/live",
  "/drivers",
  "/riders",
  "/applications",
  "/reports",
  "/trips",
  "/schedule",
  "/coverage",
  "/fleet",
  "/fleet/:id",
  "/notifications",
  "/settings",
  "/profile",
  "/finance",
  "/transactions",
  "/staff",
  "/cms",
  "/support",
  "/push",
  // Pages in the admin dashboard's permission matrix that were missing here,
  // so saving them failed validation.
  "/dashboard/system-logs",
  "/funding-sources",
  "/funding-source-setup",
  "/driver-tracking",
  // QA 25 Dec 2026: Notification Management was reachable by Super Admin only.
  "/settings/notifications",
] as const;

export type DispatcherFrontendRoute =
  (typeof DISPATCHER_FRONTEND_ROUTES)[number];

const DISPATCHER_FRONTEND_ROUTE_SET = new Set<string>(
  DISPATCHER_FRONTEND_ROUTES,
);

export const findInvalidDispatcherRoutes = (routes: string[]): string[] => {
  return [...new Set(routes)].filter(
    (route) => !DISPATCHER_FRONTEND_ROUTE_SET.has(route),
  );
};

// ---- QA-17: action permissions ------------------------------------------
//
// A permission is either a bare page ("/bookings": the old page tick, full
// access to that page) or "<page>:<action>". Roles store the second form.

export const PERMISSION_ACTIONS = [
  "view",
  "create",
  "edit",
  "delete",
  "export",
] as const;
export type CrudAction = (typeof PERMISSION_ACTIONS)[number];

/** Actions that are more than "edit" on a booking. */
export const BOOKING_SPECIAL_ACTIONS = [
  "approve",
  "assign",
  "cancel",
  "override",
] as const;
export type BookingSpecialAction = (typeof BOOKING_SPECIAL_ACTIONS)[number];

export type PermissionAction = CrudAction | BookingSpecialAction;

/** The user's own data: any access to the page covers every action. */
const PERSONAL_PAGES = new Set<string>(["/profile", "/notifications"]);

const SPECIAL_PERMISSIONS = new Set<string>(
  BOOKING_SPECIAL_ACTIONS.map((a) => `/bookings:${a}`),
);
const CRUD_SET = new Set<string>(PERMISSION_ACTIONS);

export const permissionKey = (page: string, action: PermissionAction) =>
  `${page}:${action}`;

/** "/fleet/:id:view" → ["/fleet/:id", "view"]; a bare page → [page, null]. */
export const splitPermission = (permission: string): [string, string | null] => {
  const i = permission.lastIndexOf(":");
  // "/fleet/:id" has a colon too: only a known action after it counts.
  if (i > 0) {
    const action = permission.slice(i + 1);
    if (CRUD_SET.has(action) || SPECIAL_PERMISSIONS.has(permission)) {
      return [permission.slice(0, i), action];
    }
  }
  return [permission, null];
};

export const isValidPermission = (permission: string): boolean => {
  const [page, action] = splitPermission(permission);
  if (!DISPATCHER_FRONTEND_ROUTE_SET.has(page)) return false;
  return action === null || CRUD_SET.has(action) || SPECIAL_PERMISSIONS.has(permission);
};

export const findInvalidPermissions = (permissions: string[]): string[] =>
  [...new Set(permissions)].filter((p) => !isValidPermission(p));

/** Pages the user can open at all (for the dashboard menu). */
export const pagesOfPermissions = (permissions: Iterable<string>): string[] => [
  ...new Set([...permissions].map((p) => splitPermission(p)[0])),
];

/**
 * Does this permission set allow `action` on `page`? A bare page (old page
 * tick) allows everything on it, special booking actions included.
 */
export const hasPermission = (
  permissions: Set<string>,
  page: string,
  action: PermissionAction,
): boolean => {
  if (permissions.has(page)) return true;
  if (PERSONAL_PAGES.has(page)) {
    for (const p of permissions) if (splitPermission(p)[0] === page) return true;
  }
  return permissions.has(permissionKey(page, action));
};
