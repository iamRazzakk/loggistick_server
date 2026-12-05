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
