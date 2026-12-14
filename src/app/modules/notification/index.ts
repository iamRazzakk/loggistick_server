/**
 * Public API of the notification module — In-app notifications.
 *
 * Other modules and infrastructure code import from here only, never from the
 * files inside this folder. If this module moves to its own service, this file
 * is the contract to replace with a client. HTTP routes are not exported here;
 * they are mounted by src/app/routes/index.ts.
 */
export { Notification } from "./notification.model";
export type {
  INotification,
  NotificationEvent,
  NotificationEntityType,
} from "./notification.interface";
export {
  NOTIFICATION_EVENTS,
  NOTIFICATION_ENTITY_TYPES,
} from "./notification.interface";
