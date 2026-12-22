/**
 * Public API of the notify module: QA-14 Notification Management.
 *
 * Features call notify(eventKey, context) when something happens; the catalog,
 * settings, channels, delivery log and scheduled notices live here. Other
 * modules import from this file only.
 */
export { notify, markDelivery, processStaffFanOut } from "./notify.service";
export type { NotifyContext, NotifyResult, StaffFanOutJob } from "./notify.service";
export { NOTIFY_EVENTS, NOTIFY_EVENT_KEYS, renderTemplate } from "./notify.catalog";
export type { Audience, Channel, EventDef } from "./notify.catalog";
export { NotificationDelivery, NotifySettings } from "./notify.model";
export { effectiveEvent, getNotifySettings, invalidateNotifySettings } from "./notify.settings";
export {
  NOTIFY_SCHEDULE_QUEUE,
  scheduleTripTimers,
  scheduleWillCallLimit,
  scheduleEscalation,
  startNotifyTick,
  pickupInstant,
} from "./notify.scheduler";
export {
  processTripTimer,
  processWillCallLimit,
  processEscalation,
  processHourlyTick,
  resolveTripAlerts,
} from "./notify.jobs";
export { describeTripChanges } from "./notify.changes";
