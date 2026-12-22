/**
 * Public API of the user module — Users (riders, drivers, staff) and their devices.
 *
 * Other modules and infrastructure code import from here only, never from the
 * files inside this folder. If this module moves to its own service, this file
 * is the contract to replace with a client. HTTP routes are not exported here;
 * they are mounted by src/app/routes/index.ts.
 */
export { User } from "./user.model";
export {
  InviteLog,
  markInviteFailed,
  markInviteSent,
  markInvitesAccepted,
} from "./user.inviteLog";
export { assertRiderInScope, riderScopeFilter, staffVisibilityFilter } from "./user.scope";
export { AUTH_PROVIDERS } from "./user.interface";
export type { IUser } from "./user.interface";
export { assignFcmToken, deviceTokensOf, removeInvalidFcmTokens } from "./fcmToken";
export { USER_HIDDEN_FIELDS, isObjectIdString } from "./user.query";
export { sendAccountSetupLink, unusablePassword } from "./user.invite";
export {
  DASHBOARD_ROLES,
  dashboardRoleOf,
  holdsRole,
  holdsRoleFilter,
  rolesOf,
} from "./user.roles";
