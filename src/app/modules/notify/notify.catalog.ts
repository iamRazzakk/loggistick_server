/**
 * QA-14 notification catalog: one entry per event of the Notification Matrix
 * (N-01..N-112). Who hears about it, on which channels, how urgent, and the
 * default wording. Admins can switch channels off, change urgency and edit the
 * text in Settings > Notification Management (stored in NotifySettings).
 *
 * Channels:
 *  - push:      rider/driver app: an in-app list row plus an FCM push
 *  - email:     the person's email; for staff, the routing addresses in settings
 *  - sms:       the person's verified phone with consent; for staff, routing phones
 *  - dashboard: staff bell row + live toast (urgency decides the style)
 *
 * `legacy`: channels an older code path already sends for this event (kept as
 * they are). notify() skips them so nobody gets the same notice twice.
 * Trip events have none (HLD 2026-12-22 §3B): notify() is their only
 * pipeline; the booking code sends just the live refresh event for them.
 *
 * Template variables: {{tripNo}} {{date}} {{time}} {{riderName}} {{driverName}}
 * {{amount}} {{reason}} {{pickup}} {{dropoff}} {{changes}} {{name}} {{count}}
 * {{documentName}} {{vehicle}} {{days}} {{minutes}} {{fundingSource}} {{details}}.
 * Unknown or empty variables render as "".
 */
import { DispatcherFrontendRoute } from "../../../util/permissionRouteList";

export const CHANNELS = ["push", "email", "sms", "dashboard"] as const;
export type Channel = (typeof CHANNELS)[number];

/** rider/driver of the trip; `user` = the account the event is about. */
export const AUDIENCES = ["rider", "driver", "user", "dispatch", "admin"] as const;
export type Audience = (typeof AUDIENCES)[number];
export const STAFF_AUDIENCES: readonly Audience[] = ["dispatch", "admin"];

export const URGENCIES = ["passive", "normal", "urgent"] as const;
export type Urgency = (typeof URGENCIES)[number];

/** Preference groups a person can switch per channel (mandatory events ignore them). */
export const CATEGORIES = [
  "account",
  "trip",
  "reminder",
  "payment",
  "compliance",
  "incident",
  "announcement",
  "system",
] as const;
export type Category = (typeof CATEGORIES)[number];

export type Template = { title: string; body: string };

export type EventDef = {
  key: string;
  /** Matrix rows this event covers. */
  ids: string[];
  label: string;
  category: Category;
  urgency: Urgency;
  channels: Partial<Record<Audience, Channel[]>>;
  legacy?: Partial<Record<Audience, Channel[]>>;
  /** rider/driver/user text, and `staff` for dispatch + admin. */
  templates: Partial<Record<"rider" | "driver" | "user" | "staff", Template>>;
  /**
   * What dispatch reads to a rider who has no app and no texts. Only needed
   * when the rider text tells them to do something in the app.
   */
  callScript?: string;
  /** Dashboard page a dispatcher must be allowed to view to get it. */
  staffRoute?: DispatcherFrontendRoute;
  /** Security / legally required: preferences can't switch it off. */
  mandatory?: boolean;
  /** Urgent staff notice: escalate to admins if nobody acknowledges in time. */
  ackRequired?: boolean;
};

/** An escalation carries the key of the alert it is about: prefix + key. */
export const ESCALATION_PREFIX = "system.escalation:";

const T = (title: string, body: string): Template => ({ title, body });
const TRIP = "Trip #{{tripNo}}";
// QA 2026-12-19: the time is the pickup time; say so.
const WHEN = "{{date}}, pickup {{time}}";

const defs: EventDef[] = [
  // ---------- 3. Account registration and user management ----------
  {
    key: "account.rider_registered",
    ids: ["N-01"],
    label: "New rider registration",
    category: "account",
    urgency: "passive",
    channels: { user: ["email"], dispatch: ["dashboard"], admin: ["dashboard"] },
    legacy: { user: ["email"] },
    staffRoute: "/riders",
    templates: {
      user: T("Welcome to LOGISS RIDES", "Hi {{name}}, your rider account is ready."),
      staff: T("New rider registered", "{{name}} created a rider account."),
    },
  },
  {
    key: "account.eligibility_approved",
    ids: ["N-03"],
    label: "Rider eligibility approved",
    category: "account",
    urgency: "normal",
    channels: { user: ["email", "sms", "push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/riders",
    templates: {
      user: T("You're approved to ride", "Hi {{name}}, your eligibility with {{fundingSource}} is approved. You can book trips now."),
      staff: T("Rider eligibility approved", "{{name}} is approved for {{fundingSource}}."),
    },
  },
  {
    key: "driver_application.received",
    ids: ["N-05"],
    label: "New driver application submitted",
    category: "account",
    urgency: "normal",
    channels: { user: ["email"], dispatch: ["email", "dashboard"], admin: ["email", "dashboard"] },
    legacy: { dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/applications",
    templates: {
      user: T("We received your driver application", "Hi {{name}}, thanks for applying to drive with LOGISS RIDES. We'll review your application and let you know."),
      staff: T("New driver application", "{{name}} submitted a driver application."),
    },
  },
  {
    key: "driver_application.decided",
    ids: ["N-06", "N-07", "N-08"],
    label: "Driver application approved / rejected / more documents requested",
    category: "account",
    urgency: "normal",
    channels: { user: ["email", "sms", "push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    legacy: { user: ["email", "push"] },
    staffRoute: "/applications",
    templates: {
      user: T("Your driver application: {{reason}}", "Hi {{name}}, your driver application was updated: {{reason}}. Open the app for details."),
      staff: T("Driver application {{reason}}", "{{name}}'s application: {{reason}}."),
    },
  },
  {
    key: "account.password_changed",
    ids: ["N-10"],
    label: "Password successfully changed",
    category: "account",
    urgency: "normal",
    mandatory: true,
    channels: { user: ["email"] },
    templates: {
      user: T("Your password was changed", "Hi {{name}}, the password of your LOGISS RIDES account was just changed. If this wasn't you, contact us right away."),
    },
  },
  {
    key: "account.suspended",
    ids: ["N-11"],
    label: "Account suspended or revoked",
    category: "account",
    urgency: "normal",
    mandatory: true,
    channels: { user: ["email", "push"], dispatch: ["dashboard"], admin: ["dashboard", "email"] },
    staffRoute: "/riders",
    templates: {
      user: T("Your account was suspended", "Hi {{name}}, your LOGISS RIDES account was suspended. Contact us if you have questions."),
      staff: T("Account suspended", "{{name}}'s account was suspended."),
    },
  },
  {
    key: "account.reactivated",
    ids: ["N-11"],
    label: "Account reactivated",
    category: "account",
    urgency: "normal",
    channels: { user: ["email", "push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/riders",
    templates: {
      user: T("Your account is active again", "Hi {{name}}, your LOGISS RIDES account is active again."),
      staff: T("Account reactivated", "{{name}}'s account is active again."),
    },
  },
  {
    key: "account.role_changed",
    ids: ["N-13"],
    label: "User role or permission changed",
    category: "account",
    urgency: "normal",
    mandatory: true,
    channels: { user: ["email"], dispatch: ["dashboard"], admin: ["dashboard", "email"] },
    staffRoute: "/staff",
    templates: {
      user: T("Your dashboard access changed", "Hi {{name}}, your LOGISS RIDES dashboard access was changed: {{changes}}."),
      staff: T("Access changed", "{{name}}'s access was changed: {{changes}}."),
    },
  },
  {
    key: "account.suspicious_activity",
    ids: ["N-14"],
    label: "Suspicious account activity",
    category: "account",
    urgency: "urgent",
    mandatory: true,
    channels: { user: ["email"], admin: ["email", "dashboard"] },
    templates: {
      user: T("Unusual sign-in activity", "Hi {{name}}, we noticed {{details}} on your LOGISS RIDES account. If this wasn't you, change your password and contact us."),
      staff: T("Suspicious account activity", "{{name}}: {{details}}."),
    },
  },

  // ---------- 4. Booking and trip scheduling ----------
  {
    key: "trip.requested",
    ids: ["N-15"],
    label: "New trip request submitted",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["email", "push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Trip request received", `We received your request for ${TRIP} on ${WHEN}. We'll let you know when it's confirmed.`),
      staff: T("New trip request", `${TRIP} for {{riderName}} on ${WHEN}.`),
    },
  },
  {
    key: "trip.pending_review",
    ids: ["N-16"],
    label: "Trip pending eligibility review",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Trip waiting for approval", `${TRIP} on ${WHEN} is waiting for approval.`),
      staff: T("Trip waiting for approval", `${TRIP} for {{riderName}} needs approval.`),
    },
  },
  {
    key: "trip.approved",
    ids: ["N-17"],
    label: "Trip approved and confirmed",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["email", "sms", "push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Trip confirmed", `${TRIP} on ${WHEN} is confirmed. Pickup: {{pickup}}.`),
      staff: T("Trip approved", `${TRIP} for {{riderName}} was approved.`),
    },
  },
  {
    key: "trip.rejected",
    ids: ["N-18"],
    label: "Trip rejected",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["email", "sms", "push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Trip not approved", `${TRIP} on ${WHEN} was not approved. {{reason}}`),
      staff: T("Trip rejected", `${TRIP} for {{riderName}} was rejected. {{reason}}`),
    },
  },
  {
    key: "trip.same_day_requested",
    ids: ["N-19"],
    label: "Same-day / urgent ride requested",
    category: "trip",
    urgency: "urgent",
    ackRequired: true,
    channels: { rider: ["push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Same-day request received", `We received your same-day request ${TRIP} at {{time}}. Dispatch is on it.`),
      staff: T("Same-day trip request", `${TRIP} for {{riderName}} today, pickup {{time}}.`),
    },
  },
  {
    key: "trip.series_confirmed",
    ids: ["N-20"],
    label: "Recurring trip series confirmed",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["email", "push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Recurring trips booked", "{{count}} recurring trips are booked, starting {{date}}, pickup {{time}}."),
      staff: T("Recurring trips booked", "{{count}} recurring trips for {{riderName}}."),
    },
  },
  {
    key: "trip.changed",
    ids: ["N-21", "N-22", "N-25", "N-62"],
    label: "Trip date, time or address changed / rescheduled",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["email", "sms", "push"], driver: ["push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T(`${TRIP} changed`, `${TRIP} was changed: {{changes}}.`),
      driver: T(`${TRIP} changed`, `${TRIP} was changed: {{changes}}.`),
      staff: T(`${TRIP} changed`, `${TRIP} for {{riderName}}: {{changes}}.`),
    },
  },
  {
    key: "trip.cancelled_by_rider",
    ids: ["N-23", "N-63"],
    label: "Trip canceled by rider",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["email", "sms", "push"], driver: ["push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Trip cancelled", `You cancelled ${TRIP} on ${WHEN}.`),
      driver: T(`${TRIP} cancelled`, `The rider cancelled ${TRIP} on ${WHEN}.`),
      staff: T("Trip cancelled by rider", `{{riderName}} cancelled ${TRIP}.`),
    },
  },
  {
    key: "trip.cancelled_by_staff",
    ids: ["N-24", "N-63"],
    label: "Trip canceled by LOGISS",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["email", "sms", "push"], driver: ["push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Trip cancelled", `${TRIP} on ${WHEN} was cancelled by LOGISS RIDES. {{reason}}`),
      driver: T(`${TRIP} cancelled`, `${TRIP} on ${WHEN} was cancelled by dispatch.`),
      staff: T("Trip cancelled", `${TRIP} for {{riderName}} was cancelled. {{reason}}`),
    },
  },
  {
    key: "trip.unassigned_near_pickup",
    ids: ["N-26"],
    label: "Trip approaching pickup without driver",
    category: "trip",
    urgency: "urgent",
    ackRequired: true,
    channels: { dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      staff: T("No driver yet", `${TRIP} for {{riderName}} picks up at {{time}} ({{minutes}} min) and has no driver.`),
    },
  },
  {
    key: "trip.eligibility_conflict",
    ids: ["N-27"],
    label: "Funding source / eligibility conflict",
    category: "trip",
    urgency: "urgent",
    channels: { rider: ["push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Trip request needs review", "Your trip request for {{date}} needs a review by dispatch before it can go ahead."),
      staff: T("Eligibility conflict", `${TRIP} for {{riderName}}: {{reason}}`),
    },
  },
  {
    key: "trip.reminder_day_before",
    ids: ["N-28"],
    label: "Reminder before pickup (default 24 h)",
    category: "reminder",
    urgency: "normal",
    channels: { rider: ["email", "push"] },
    templates: {
      rider: T("Trip reminder", `Reminder: ${TRIP} picks you up on {{date}} at {{time}} from {{pickup}}.`),
    },
  },
  {
    key: "trip.reminder_hour_before",
    ids: ["N-29"],
    label: "Reminder shortly before pickup (default 60 min)",
    category: "reminder",
    urgency: "normal",
    channels: { rider: ["sms", "push"] },
    templates: {
      rider: T("Pickup soon", `Your pickup for ${TRIP} is at {{time}} ({{minutes}} min). Please be ready.`),
    },
  },

  // ---------- 5. Driver assignment and dispatch ----------
  {
    key: "trip.driver_assigned",
    ids: ["N-30", "N-60"],
    label: "Driver assigned to trip",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["push"], driver: ["sms", "push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Driver assigned", `{{driverName}} will drive ${TRIP} on ${WHEN}.`),
      driver: T("New trip assigned", `${TRIP} on ${WHEN}. Pickup: {{pickup}}.`),
      staff: T("Driver assigned", `{{driverName}} assigned to ${TRIP}.`),
    },
  },
  {
    key: "trip.driver_removed",
    ids: ["N-34", "N-35"],
    label: "Trip unassigned / reassigned",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["push"], driver: ["push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Driver change", `${TRIP} has a driver change. We'll let you know who is driving.`),
      driver: T(`${TRIP} removed`, `You are no longer assigned to ${TRIP} on ${WHEN}.`),
      staff: T("Driver removed", `{{driverName}} was taken off ${TRIP}.`),
    },
  },
  {
    // QA 12/22 round 6 #9: staff moved the trip back to Pending Review (the
    // driver, if any, is taken off). The rider hears this instead of
    // "driver change"; the removed driver still gets "trip.driver_removed".
    key: "trip.back_to_review",
    ids: ["N-34"],
    label: "Trip moved back to review",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["push"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Trip under review", `${TRIP} on ${WHEN} is under review again. We'll let you know when it's confirmed.`),
    },
  },
  {
    key: "trip.rule_override",
    ids: ["N-36", "N-105"],
    label: "Dispatcher override / manual administrative override",
    category: "trip",
    urgency: "normal",
    channels: { admin: ["dashboard"] },
    templates: {
      staff: T("Rule override", `${TRIP}: {{name}} overrode a rule. {{reason}}`),
    },
  },
  {
    key: "trip.schedule_conflict",
    ids: ["N-37"],
    label: "Driver schedule conflict",
    category: "trip",
    urgency: "urgent",
    channels: { driver: ["push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      driver: T("Schedule conflict", `${TRIP} overlaps another trip of yours at {{time}}. Dispatch will check.`),
      staff: T("Driver schedule conflict", `{{driverName}} has overlapping trips at {{time}} (${TRIP}).`),
    },
  },
  {
    key: "driver.offline_with_trips",
    ids: ["N-40"],
    label: "Driver goes offline with outstanding trips",
    category: "trip",
    urgency: "urgent",
    ackRequired: true,
    channels: { driver: ["push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/drivers",
    templates: {
      driver: T("You still have trips", "You went off duty with {{count}} trip(s) still assigned today. Dispatch has been told."),
      staff: T("Driver offline with trips", "{{driverName}} went off duty with {{count}} assigned trip(s) today."),
    },
  },

  // ---------- 6. Live trip status ----------
  {
    key: "trip.driver_en_route",
    ids: ["N-41"],
    label: "Driver en route",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["sms", "push"] },
    templates: { rider: T("Driver on the way", "LOGISS RIDES: {{driverName}} is on the way for " + TRIP + ".") },
  },
  {
    key: "trip.driver_approaching",
    ids: ["N-42"],
    label: "Driver about 5 minutes away",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["push"] },
    templates: { rider: T("Your driver is almost there", "{{driverName}} is about {{minutes}} min away. Please get ready.") },
  },
  {
    key: "trip.driver_arrived",
    ids: ["N-43"],
    label: "Driver arrived at pickup",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["sms", "push"] },
    templates: { rider: T("Your driver has arrived", "{{driverName}} is waiting at {{pickup}}.") },
  },
  {
    key: "trip.driver_late",
    ids: ["N-49"],
    label: "Driver running late",
    category: "trip",
    urgency: "urgent",
    ackRequired: true,
    channels: { rider: ["sms", "push"], driver: ["push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Your driver is running late", `${TRIP}: your driver is running late. Dispatch is following up.`),
      driver: T("You're late for pickup", `${TRIP} pickup was {{time}}. Update dispatch if you need help.`),
      staff: T("Driver late", `{{driverName}} has not arrived for ${TRIP} (pickup {{time}}, {{minutes}} min late).`),
    },
  },
  {
    key: "trip.pickup_missed",
    ids: ["N-50"],
    label: "Pickup window missed",
    category: "trip",
    urgency: "urgent",
    ackRequired: true,
    channels: { rider: ["sms", "push"], driver: ["push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Pickup delayed", `${TRIP}: the pickup window has passed. Dispatch will contact you.`),
      driver: T("Pickup window missed", `${TRIP}: the pickup window has passed. Contact dispatch.`),
      staff: T("Pickup window missed", `${TRIP} for {{riderName}} (pickup {{time}}) has not been picked up.`),
    },
  },
  {
    key: "trip.no_show",
    ids: ["N-51"],
    label: "Passenger no-show recorded",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["email", "sms", "push"], driver: ["push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Trip marked as no-show", `${TRIP} on ${WHEN} was marked as a no-show. {{reason}}`),
      driver: T(`${TRIP} no-show`, `${TRIP} was marked as a no-show. {{reason}}`),
      staff: T("No-show", `${TRIP} for {{riderName}} was marked as a no-show. {{reason}}`),
    },
  },
  {
    key: "trip.invalid_transition",
    ids: ["N-52"],
    label: "Repeated invalid status steps",
    category: "trip",
    urgency: "normal",
    channels: { dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: { staff: T("Driver stuck on a trip step", `{{driverName}} tried an invalid step on ${TRIP} {{count}} times: {{details}}`) },
  },
  {
    key: "trip.gps_issue",
    ids: ["N-53", "N-54"],
    label: "GPS verification failed / GPS lost during trip",
    category: "trip",
    urgency: "urgent",
    channels: { driver: ["push"], dispatch: ["dashboard"] },
    staffRoute: "/live",
    templates: {
      driver: T("Location problem", `${TRIP}: we can't confirm your location. Check that location is on.`),
      staff: T("GPS problem", `${TRIP} ({{driverName}}): {{details}}.`),
    },
  },
  {
    key: "incident.emergency",
    ids: ["N-55"],
    label: "Emergency / safety incident",
    category: "incident",
    urgency: "urgent",
    mandatory: true,
    ackRequired: true,
    channels: { driver: ["push"], dispatch: ["sms", "dashboard"], admin: ["email", "sms", "dashboard"] },
    staffRoute: "/operations",
    templates: {
      driver: T("Emergency reported", "Dispatch has your emergency report. If anyone is in danger, call 911."),
      staff: T("EMERGENCY reported", `Emergency on ${TRIP}. Open the trip and acknowledge.`),
    },
  },

  // ---------- 7. Will Call and round trip ----------
  {
    key: "trip.round_trip_confirmed",
    ids: ["N-56"],
    label: "Round-trip booking confirmed",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["email", "sms", "push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Round trip booked", `Your round trip on ${WHEN} is booked. {{details}}`),
      staff: T("Round trip booked", `Round trip for {{riderName}} on {{date}}.`),
    },
  },
  {
    key: "trip.will_call_pending",
    ids: ["N-57"],
    label: "Outbound completed; Will Call return pending",
    callScript: "Your return trip is on Will Call. When you're ready, please call dispatch to request your pickup.",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      // QA 25 Dec 2026: read out by phone, so no app instruction (callScript).
      rider: T("Ready for your return?", "When you're ready to go back, request your return ride in the app or call dispatch."),
      staff: T("Will Call return pending", `{{riderName}}'s outbound trip is done; return (${TRIP}) is on Will Call.`),
    },
  },
  {
    key: "trip.will_call_requested",
    ids: ["N-58"],
    label: "Rider requests Will Call return",
    category: "trip",
    urgency: "urgent",
    ackRequired: true,
    channels: { rider: ["sms", "push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Return requested", "We got your return request. Dispatch is arranging your driver."),
      staff: T("Will Call return requested", `{{riderName}} is ready for the return (${TRIP}).`),
    },
  },
  {
    key: "trip.will_call_activated",
    ids: ["N-59"],
    label: "Dispatcher activates Will Call return",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["sms", "push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Return scheduled", `Your return ride ${TRIP} is scheduled for {{time}}.`),
      staff: T("Will Call return scheduled", `Return ${TRIP} for {{riderName}} scheduled at {{time}}.`),
    },
  },
  {
    key: "trip.will_call_limit",
    ids: ["N-61"],
    label: "Will Call near contractual response limit",
    category: "trip",
    urgency: "urgent",
    ackRequired: true,
    channels: { dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      staff: T("Will Call response limit", `Return ${TRIP} for {{riderName}} was requested {{minutes}} min ago and has no driver.`),
    },
  },

  // ---------- 8. Payments ----------
  {
    key: "payment.charged",
    ids: ["N-67"],
    label: "Copay / private-pay charge successful",
    category: "payment",
    urgency: "normal",
    channels: { rider: ["email", "push"], admin: ["dashboard"] },
    legacy: { rider: ["push"], admin: ["dashboard"] },
    templates: {
      rider: T("Payment received", `We received {{amount}} for ${TRIP}. Thank you.`),
      staff: T("Payment received", `{{amount}} for ${TRIP}.`),
    },
  },
  {
    key: "payment.declined",
    ids: ["N-68", "N-66"],
    label: "Payment declined",
    category: "payment",
    urgency: "normal",
    channels: { rider: ["email", "sms", "push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    legacy: { dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/transactions",
    templates: {
      rider: T("Payment didn't go through", `We couldn't collect {{amount}} for ${TRIP}. Please update your card in the app.`),
      staff: T("Payment failed", `{{amount}} for ${TRIP} failed. {{reason}}`),
    },
  },
  {
    key: "payment.outstanding",
    ids: ["N-69"],
    label: "Outstanding payment reminder",
    category: "payment",
    urgency: "normal",
    channels: { rider: ["email", "sms"], admin: ["dashboard"] },
    templates: {
      rider: T("Payment reminder", `{{amount}} for ${TRIP} on {{date}} is still unpaid. Please pay in the app.`),
      staff: T("Unpaid co-pay", `{{amount}} for ${TRIP} ({{riderName}}) is still unpaid.`),
    },
  },
  {
    key: "payment.refunded",
    ids: ["N-72"],
    label: "Refund processed",
    category: "payment",
    urgency: "normal",
    channels: { rider: ["email", "push"], admin: ["dashboard"] },
    templates: {
      rider: T("Refund processed", `We refunded {{amount}} for ${TRIP}.`),
      staff: T("Refund processed", `{{amount}} refunded for ${TRIP}.`),
    },
  },
  {
    key: "payment.receipt",
    ids: ["N-73"],
    label: "Payment receipt",
    category: "payment",
    urgency: "passive",
    channels: { rider: ["email"] },
    templates: {
      rider: T("Your LOGISS RIDES receipt", `Receipt for ${TRIP} on {{date}}: {{amount}} paid. Pickup {{pickup}}, drop-off {{dropoff}}.`),
    },
  },
  {
    key: "payment.discrepancy",
    ids: ["N-74", "N-77"],
    label: "Billing discrepancy / unauthorized or duplicate payment",
    category: "payment",
    urgency: "urgent",
    channels: { admin: ["email", "dashboard"] },
    templates: { staff: T("Payment needs review", `${TRIP}: {{details}}`) },
  },
  {
    key: "payment.dispute",
    ids: ["N-76"],
    label: "Dispute / chargeback",
    category: "payment",
    urgency: "urgent",
    ackRequired: true,
    channels: { admin: ["email", "dashboard"] },
    templates: { staff: T("Payment dispute opened", `A dispute was opened for {{amount}} (${TRIP}). {{reason}}`) },
  },

  // ---------- 9. Driver compliance and vehicles ----------
  {
    key: "driver_document.uploaded",
    ids: ["N-78", "N-86"],
    label: "Driver document uploaded / replaced",
    category: "compliance",
    urgency: "passive",
    channels: { driver: ["push"], admin: ["dashboard"] },
    legacy: { admin: ["dashboard"] },
    templates: {
      driver: T("Document received", "We received your {{documentName}}. We'll review it soon."),
      staff: T("Driver document uploaded", "{{driverName}} uploaded {{documentName}}."),
    },
  },
  {
    key: "driver_document.reviewed",
    ids: ["N-79", "N-80"],
    label: "Driver document approved / rejected",
    category: "compliance",
    urgency: "normal",
    channels: { driver: ["email", "push"], admin: ["dashboard"] },
    legacy: { driver: ["push"] },
    templates: {
      driver: T("Document {{reason}}", "Your {{documentName}} was {{reason}}."),
      staff: T("Document {{reason}}", "{{driverName}}'s {{documentName}} was {{reason}}."),
    },
  },
  {
    key: "driver_document.expiring",
    ids: ["N-81", "N-82", "N-83", "N-84"],
    label: "Driver document expiring (30/15/7/1 days)",
    category: "compliance",
    urgency: "normal",
    channels: { driver: ["email", "sms", "push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    legacy: { driver: ["email", "push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/drivers",
    templates: {
      driver: T("Document expiring", "Your {{documentName}} expires in {{days}} day(s). Please upload a new one."),
      staff: T("Driver document expiring", "{{driverName}}'s {{documentName}} expires in {{days}} day(s)."),
    },
  },
  {
    key: "driver_document.expired",
    ids: ["N-85"],
    label: "Driver document expired",
    category: "compliance",
    urgency: "urgent",
    channels: { driver: ["email", "sms", "push"], dispatch: ["dashboard"], admin: ["email", "dashboard"] },
    legacy: { driver: ["email", "push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/drivers",
    templates: {
      driver: T("Document expired", "Your {{documentName}} has expired. Upload a new one to keep driving."),
      staff: T("Driver document expired", "{{driverName}}'s {{documentName}} has expired."),
    },
  },
  {
    key: "vehicle.expiring",
    ids: ["N-87"],
    label: "Vehicle registration / insurance near expiry",
    category: "compliance",
    urgency: "normal",
    channels: { driver: ["push"], dispatch: ["dashboard"], admin: ["email", "dashboard"] },
    staffRoute: "/fleet",
    templates: {
      driver: T("Vehicle paperwork expiring", "{{vehicle}}: {{documentName}} expires in {{days}} day(s)."),
      staff: T("Vehicle paperwork expiring", "{{vehicle}}: {{documentName}} expires in {{days}} day(s)."),
    },
  },
  {
    key: "vehicle.maintenance_due",
    ids: ["N-88"],
    label: "Vehicle maintenance due",
    category: "compliance",
    urgency: "normal",
    channels: { driver: ["push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/fleet",
    templates: {
      driver: T("Service due", "{{vehicle}} is due for service on {{date}}."),
      staff: T("Vehicle service due", "{{vehicle}} is due for service on {{date}}."),
    },
  },
  {
    key: "vehicle.out_of_service",
    ids: ["N-90", "N-38"],
    label: "Vehicle taken out of service / breakdown",
    category: "compliance",
    urgency: "urgent",
    channels: { driver: ["push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/fleet",
    templates: {
      driver: T("Vehicle out of service", "{{vehicle}} was taken out of service. Contact dispatch about your trips."),
      staff: T("Vehicle out of service", "{{vehicle}} is out of service. {{count}} upcoming trip(s) affected."),
    },
  },

  // ---------- 10. Feedback, incidents and complaints ----------
  {
    key: "trip.rating_request",
    ids: ["N-91"],
    label: "Post-trip rating request",
    category: "trip",
    urgency: "passive",
    channels: { rider: ["push"] },
    templates: { rider: T("How was your trip?", `Rate your ride for ${TRIP} with {{driverName}}.`) },
  },
  {
    key: "report.submitted",
    ids: ["N-92", "N-94", "N-95", "N-97", "N-98"],
    label: "Complaint / incident / lost item reported",
    category: "incident",
    urgency: "normal",
    channels: { user: ["email", "push"], dispatch: ["dashboard"], admin: ["email", "dashboard"] },
    staffRoute: "/reports",
    templates: {
      user: T("We received your report", "Thanks, we received your report ({{reason}}). Our team will follow up."),
      staff: T("New report: {{reason}}", "{{name}} reported {{reason}}{{details}}."),
    },
  },
  {
    key: "report.urgent",
    ids: ["N-94", "N-98"],
    label: "Driver incident / accident reported (urgent)",
    category: "incident",
    urgency: "urgent",
    ackRequired: true,
    channels: { dispatch: ["sms", "dashboard"], admin: ["email", "sms", "dashboard"] },
    staffRoute: "/reports",
    templates: { staff: T("URGENT report: {{reason}}", "{{name}} reported {{reason}}. Open the report and acknowledge.") },
  },
  {
    key: "report.resolved",
    ids: ["N-96"],
    label: "Complaint response / resolution",
    category: "incident",
    urgency: "normal",
    channels: { user: ["email", "push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/reports",
    templates: {
      user: T("Update on your report", "Your report ({{reason}}) is now {{details}}."),
      staff: T("Report updated", "{{name}}'s report ({{reason}}) is now {{details}}."),
    },
  },
  {
    key: "driver.low_rating",
    ids: ["N-93"],
    label: "Low passenger rating",
    category: "incident",
    urgency: "normal",
    channels: { dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/drivers",
    templates: { staff: T("Low rating", `{{driverName}} got {{count}} star(s) on ${TRIP}. {{details}}`) },
  },

  // ---------- 11. Administrative and system ----------
  {
    key: "eligibility.imported",
    ids: ["N-99", "N-100"],
    label: "Approved passenger list imported / rejected records",
    category: "system",
    urgency: "normal",
    channels: { dispatch: ["dashboard"], admin: ["email", "dashboard"] },
    staffRoute: "/riders",
    templates: { staff: T("Passenger list imported", "{{name}} imported {{count}} record(s) for {{fundingSource}}. {{details}}") },
  },
  {
    key: "eligibility.expiring",
    ids: ["N-101"],
    label: "Passenger eligibility near expiry",
    category: "account",
    urgency: "normal",
    channels: { user: ["email", "push"], admin: ["dashboard"] },
    templates: {
      user: T("Your ride eligibility ends soon", "Hi {{name}}, your eligibility with {{fundingSource}} ends on {{date}}."),
      staff: T("Eligibility ending", "{{count}} rider(s) lose eligibility within {{days}} day(s)."),
    },
  },
  {
    key: "eligibility.suspended",
    ids: ["N-102"],
    label: "Funding approval suspended / revoked",
    category: "account",
    urgency: "normal",
    channels: { user: ["email", "push"], dispatch: ["dashboard"], admin: ["dashboard"] },
    staffRoute: "/riders",
    templates: {
      user: T("Your ride eligibility changed", "Hi {{name}}, your eligibility with {{fundingSource}} is now {{reason}}. Contact us with questions."),
      staff: T("Eligibility {{reason}}", "{{name}}'s eligibility with {{fundingSource}} is now {{reason}}."),
    },
  },
  {
    key: "funding_source.policy_changed",
    ids: ["N-103"],
    label: "Funding source policy modified",
    category: "system",
    urgency: "normal",
    channels: { admin: ["email", "dashboard"] },
    templates: { staff: T("Funding Source policy changed", "{{name}} changed {{fundingSource}}: {{changes}}.") },
  },
  {
    key: "trip.limit_reached",
    ids: ["N-104"],
    label: "Daily / monthly trip limit reached",
    category: "trip",
    urgency: "normal",
    channels: { rider: ["push"], dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: {
      rider: T("Trip limit reached", "You've reached your {{reason}} trip limit with {{fundingSource}}."),
      staff: T("Trip limit reached", "{{riderName}} reached the {{reason}} trip limit."),
    },
  },
  {
    key: "ops.daily_summary",
    ids: ["N-106"],
    label: "Daily operations summary",
    category: "system",
    urgency: "passive",
    channels: { admin: ["email", "dashboard"] },
    templates: { staff: T("Daily summary {{date}}", "{{details}}") },
  },
  {
    key: "ops.unresolved_trips",
    ids: ["N-107"],
    label: "Unresolved trips at end of day",
    category: "system",
    urgency: "urgent",
    channels: { dispatch: ["email", "dashboard"], admin: ["dashboard"] },
    staffRoute: "/bookings",
    templates: { staff: T("Unresolved trips {{date}}", "{{count}} trip(s) today are still open: {{details}}") },
  },
  {
    key: "system.integration_failure",
    ids: ["N-108", "N-109"],
    label: "System outage / maps, payment or messaging failure",
    category: "system",
    urgency: "urgent",
    channels: { admin: ["email", "sms", "dashboard"] },
    templates: { staff: T("Integration problem: {{name}}", "{{details}}") },
  },
  {
    key: "system.delivery_failed",
    ids: ["N-110"],
    label: "Notification delivery repeatedly failed",
    category: "system",
    urgency: "normal",
    channels: { admin: ["dashboard"] },
    templates: { staff: T("Notifications not delivered", "{{count}} {{name}} notification(s) failed in the last hour. Open delivery history.") },
  },
  {
    key: "system.escalation",
    ids: ["N-26", "N-33", "N-49", "N-50", "N-61"],
    label: "Urgent alert not acknowledged (escalation)",
    category: "system",
    urgency: "urgent",
    mandatory: true,
    channels: { admin: ["email", "dashboard"] },
    templates: { staff: T("Not acknowledged: {{name}}", "Nobody acknowledged \"{{name}}\" within {{minutes}} min. {{details}}") },
  },
  {
    key: "rider.unreachable",
    ids: ["Channel fallback"],
    label: "Rider has no app and no SMS consent (dispatch should call)",
    category: "trip",
    urgency: "normal",
    channels: { dispatch: ["dashboard"] },
    staffRoute: "/bookings",
    templates: { staff: T("Call the rider", "{{riderName}} has no app and no text consent. Tell them: {{details}}") },
  },
  {
    key: "announcement",
    ids: ["N-111", "N-112"],
    label: "Planned maintenance / admin broadcast",
    category: "announcement",
    urgency: "normal",
    channels: { user: ["email", "sms", "push"] },
    templates: { user: T("{{name}}", "{{details}}") },
  },
];

export const NOTIFY_EVENTS: Record<string, EventDef> = Object.fromEntries(defs.map((d) => [d.key, d]));
export const NOTIFY_EVENT_KEYS = defs.map((d) => d.key);
export type NotifyEventKey = string;

/**
 * Matrix rows that are Not Applicable to how the product works (see the QA-14
 * response sheet). Listed so the settings page can show them.
 * Each has the matrix title and the reason.
 */
export const NOT_APPLICABLE: Record<string, { title: string; reason: string }> = {
  "N-04": { title: "Registration rejected or additional information required", reason: "Signup is matched to the approved passenger list instantly; there is no rider review state, so a registration is never rejected or put on hold." },
  "N-31": { title: "Driver acknowledges assignment", reason: "Drivers don't acknowledge assignments: an assigned trip goes straight to en route." },
  "N-32": { title: "Driver declines assignment, where allowed", reason: "Drivers can't decline an assignment in the app; dispatch reassigns." },
  "N-33": { title: "Driver fails to acknowledge assignment", reason: "Depends on N-31 (no acknowledgement step)." },
  "N-65": { title: "Payment preauthorization successful", reason: "No separate notice. When a funding source has \"Authorize copay at booking\" on and card holds are enabled on the server, the hold is written to the trip's audit trail." },
  "N-66": { title: "Payment preauthorization failed", reason: "No separate notice. A failed hold is written to the trip's audit trail and tried again; a failed charge is covered by N-68 (payment declined)." },
  "N-70": { title: "Cancellation fee actually charged", reason: "Decision pending: the late-cancellation fee is calculated into the fare. It is not charged to the card automatically." },
  "N-71": { title: "No-show fee actually charged", reason: "Decision pending: the no-show fee is calculated into the fare. It is not charged to the card automatically." },
  "N-75": { title: "County or agency invoice generated", reason: "No county / agency invoicing in the product." },
  "N-89": { title: "Vehicle inspection failed", reason: "No vehicle inspection workflow in the product." },
};

/** Replaces {{var}}; unknown / empty values become "" and spaces are tidied. */
export const renderTemplate = (text: string, vars: Record<string, unknown>) =>
  text
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, name: string) => {
      const value = vars[name];
      return value == null ? "" : String(value);
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,])/g, "$1")
    .trim();
