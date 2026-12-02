/** Field allow-lists: which request fields each kind of write may set. */

// Fields a person may set on public signup. Everything else
// (verified, isAdminVerifiedDriver, isBanned, accessScope, applicationStatus,
// trip, stripe ids, …) is ignored and falls back to the schema defaults.
export const SIGNUP_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
  "contact",
  "email",
  "password",
  "role",
  "location",
  "county",
  "authorizationID",
] as const;

export const DRIVER_DATA_FIELDS = [
  "driverExperience",
  "licenseNumber",
  "licenseClass",
  "expirationDate",
  "licenseImage",
] as const;

// Fields a logged-in user may change on their own profile.
export const PROFILE_UPDATE_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
  "contact",
  "location",
  "profile",
  "isPushNotificationEnabled",
] as const;

// Fields an admin/dispatcher may set when creating a driver.
export const ADMIN_DRIVER_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
  "contact",
  "email",
  "password",
  "location",
  "county",
] as const;

// Fields a driver may change on their own application
// (PATCH /user/driver-application). Never role / approval / email / password.
export const DRIVER_APPLICATION_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
  "contact",
  "location",
] as const;

// driverData fields a driver may change; licenseImage is rebuilt by the server.
export const DRIVER_APPLICATION_DATA_FIELDS = DRIVER_DATA_FIELDS.filter(
  (field) => field !== "licenseImage",
);

export const pickFields =<T extends Record<string, any>>(
  source: T | undefined,
  fields: readonly string[],
) => {
  const result: Record<string, unknown> = {};
  if (!source || typeof source !== "object") return result;
  for (const field of fields) {
    if (source[field] !== undefined) result[field] = source[field];
  }
  return result;
};
