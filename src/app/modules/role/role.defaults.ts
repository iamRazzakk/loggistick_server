/**
 * QA-17 default role templates (from the client's register, Rev 3). They are
 * created once when missing and can then be edited like any other role. The
 * choices are examples, not fixed rules. Super Admin is not a template: it is
 * not created from the dashboard. Driver is an app account, not a staff role.
 */
import { CrudAction, permissionKey, BookingSpecialAction } from "../../../util/permissionRouteList";

const ALL: CrudAction[] = ["view", "create", "edit", "delete", "export"];
const VIEW: CrudAction[] = ["view"];

const grant = (page: string, actions: (CrudAction | BookingSpecialAction)[]) =>
  actions.map((a) => permissionKey(page, a));

const personal = [...grant("/profile", VIEW), ...grant("/notifications", VIEW)];

export interface RoleTemplate {
  templateKey: string;
  name: string;
  description: string;
  permissions: string[];
}

export const ROLE_TEMPLATES: RoleTemplate[] = [
  {
    templateKey: "admin",
    name: "Admin",
    description: "Delegated administrative operations and configuration.",
    permissions: [
      "/dashboard", "/operations", "/bookings", "/bookings/fare-payment", "/live",
      "/drivers", "/riders", "/applications", "/reports", "/trips", "/schedule",
      "/coverage", "/fleet", "/fleet/:id", "/notifications", "/settings",
      "/profile", "/finance", "/transactions", "/staff", "/cms", "/support",
      "/push", "/dashboard/system-logs", "/funding-sources",
      "/funding-source-setup", "/driver-tracking",
    ].flatMap((page) => grant(page, ALL)).concat(
      grant("/bookings", ["approve", "assign", "cancel", "override"]),
    ),
  },
  {
    templateKey: "operations-manager",
    name: "Operations Manager",
    description: "Daily operations, dispatch, performance and incident oversight.",
    permissions: [
      ...grant("/dashboard", VIEW),
      ...grant("/operations", ["view", "create", "edit"]),
      ...grant("/bookings", ["view", "create", "edit", "approve", "assign", "cancel"]),
      ...grant("/live", VIEW),
      ...grant("/drivers", ["view", "create", "edit"]),
      ...grant("/riders", ["view", "create", "edit"]),
      ...grant("/trips", VIEW),
      ...grant("/schedule", VIEW),
      ...grant("/driver-tracking", VIEW),
      ...grant("/transactions", VIEW),
      ...grant("/reports", ["view", "export"]),
      ...grant("/dashboard/system-logs", VIEW),
      ...personal,
    ],
  },
  {
    templateKey: "dispatcher",
    name: "Dispatcher",
    description: "Booking, scheduling, assign/unassign and tracking.",
    permissions: [
      ...grant("/dashboard", VIEW),
      ...grant("/operations", VIEW),
      ...grant("/bookings", ["view", "create", "edit", "approve", "assign", "cancel"]),
      ...grant("/live", VIEW),
      ...grant("/drivers", VIEW),
      ...grant("/riders", VIEW),
      ...grant("/trips", VIEW),
      ...grant("/schedule", VIEW),
      ...grant("/driver-tracking", VIEW),
      ...personal,
    ],
  },
  {
    templateKey: "booking-coordinator",
    name: "Booking Coordinator",
    description: "Reservations, edits and cancellations within policy.",
    permissions: [
      ...grant("/bookings", ["view", "create", "edit", "cancel"]),
      ...grant("/riders", ["view", "create", "edit"]),
      ...grant("/trips", VIEW),
      ...grant("/schedule", VIEW),
      ...personal,
    ],
  },
  {
    templateKey: "facility-coordinator",
    name: "Agency / Facility Coordinator",
    description: "Book and view rides for authorized clients.",
    permissions: [
      ...grant("/bookings", ["view", "create"]),
      ...grant("/trips", VIEW),
      ...personal,
    ],
  },
  {
    templateKey: "funding-source-manager",
    name: "Funding Source Manager",
    description: "Eligibility, funding source rules and configuration.",
    permissions: [
      ...grant("/funding-sources", ALL),
      ...grant("/funding-source-setup", ALL),
      ...grant("/coverage", ALL),
      ...grant("/riders", ["view", "edit"]),
      ...grant("/finance", VIEW),
      ...personal,
    ],
  },
  {
    templateKey: "finance-billing",
    name: "Finance & Billing Officer",
    description: "Transactions, copays, invoices and exports.",
    permissions: [
      ...grant("/transactions", ["view", "export"]),
      ...grant("/finance", ["view", "create", "edit", "export"]),
      ...grant("/reports", ["view", "export"]),
      ...grant("/bookings", VIEW),
      ...grant("/bookings/fare-payment", VIEW),
      ...grant("/trips", ["view", "export"]),
      ...personal,
    ],
  },
  {
    templateKey: "fleet-manager",
    name: "Fleet Manager",
    description: "Vehicles, maintenance and inspections.",
    permissions: [
      ...grant("/fleet", ALL),
      ...grant("/fleet/:id", ALL),
      ...grant("/operations", ["view", "create", "edit", "delete"]),
      ...grant("/drivers", VIEW),
      ...grant("/driver-tracking", VIEW),
      ...personal,
    ],
  },
  {
    templateKey: "compliance-officer",
    name: "Compliance Officer",
    description: "Driver documents, incidents, complaints and audit review.",
    permissions: [
      ...grant("/applications", ["view", "edit"]),
      ...grant("/drivers", ["view", "edit"]),
      ...grant("/reports", ["view", "create", "edit", "export"]),
      ...grant("/dashboard/system-logs", VIEW),
      ...grant("/trips", VIEW),
      ...personal,
    ],
  },
  {
    templateKey: "county-viewer",
    name: "Government / County Viewer",
    description: "Read-only reports and dashboards.",
    permissions: [
      ...grant("/dashboard", VIEW),
      ...grant("/reports", ["view", "export"]),
      ...grant("/trips", VIEW),
      ...personal,
    ],
  },
];
