/**
 * User use cases, grouped by intent: own account, directory listings,
 * dispatcher management and admin actions on drivers. Each group lives in its
 * own file; this file only assembles the UserService the controller uses.
 */
import {
  createUserToDB,
  getUserProfileFromDB,
  updateProfileToDB,
} from "./user.account.service";
import {
  getAllDriverApplicationsFromDB,
  getAllDriversFromDB,
  getAllRidersFromDB,
} from "./user.directory.service";
import {
  createDispatcherAsAdminIntoDB,
  getAllDispatchersFromDB,
  updateDispatcherRoutesIntoDB,
  resendDispatcherInviteIntoDB,
  revokeDispatcherInviteIntoDB,
  getInviteLogsFromDB,
  updateDispatcherAccessIntoDB,
  removeDashboardAccessFromDB,
  getStaffAccessFromDB,
} from "./user.dispatcher.service";
import {
  bannedUserAndDriverFromDB,
  createDriverAsAdminIntoDB,
  updateDriverApplicationIntoDB,
} from "./user.admin.service";

export const UserService = {
  createUserToDB,
  getUserProfileFromDB,
  updateProfileToDB,
  getAllDriversFromDB,
  getAllRidersFromDB,
  getAllDriverApplicationsFromDB,
  createDispatcherAsAdminIntoDB,
  updateDispatcherRoutesIntoDB,
  resendDispatcherInviteIntoDB,
  revokeDispatcherInviteIntoDB,
  getInviteLogsFromDB,
  updateDispatcherAccessIntoDB,
  removeDashboardAccessFromDB,
  getStaffAccessFromDB,
  getAllDispatchersFromDB,
  createDriverAsAdminIntoDB,
  bannedUserAndDriverFromDB,
  updateDriverApplicationIntoDB,
};
