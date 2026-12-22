/** Admin actions: create drivers, ban users, review driver applications. */
import { getDataScope } from "../../../helpers/dataScope";
import { assertRiderInScope } from "./user.scope";
import { IUser } from "./user.interface";
import { JwtPayload } from "jsonwebtoken";
import { User } from "./user.model";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { sendAccountSetupLink, unusablePassword } from "./user.invite";
import { USER_ROLES } from "../../../enums/user";
import { holdsRole } from "./user.roles";
import {
  DRIVER_DATA_FIELDS,
  ADMIN_DRIVER_FIELDS,
  DRIVER_APPLICATION_FIELDS,
  DRIVER_APPLICATION_DATA_FIELDS,
  pickFields,
} from "./user.fields";
import { USER_HIDDEN_FIELDS, isObjectIdString } from "./user.query";
import { notifyStaff } from "../../../helpers/notificationsHelper";
import { invalidateStaffRecipients } from "../../../helpers/staffRecipientCache";
import { notify } from "../notify";
import { errorLogger } from "../../../shared/logger";

export const createDriverAsAdminIntoDB = async (payload: IUser, actor?: JwtPayload) => {
  // role is always DRIVER here — never taken from the body. QA-19: a password
  // in the body is ignored; the driver sets their own from the emailed link.
  const result = await User.create({
    ...pickFields(payload, ADMIN_DRIVER_FIELDS),
    password: unusablePassword(),
    driverData: pickFields(payload.driverData, DRIVER_DATA_FIELDS),
    role: USER_ROLES.DRIVER,
    verified: true,
    isAdminVerifiedDriver: true,
    applicationStatus: "approved",
  });
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to create driver");
  }
  await sendAccountSetupLink(result, "driver", { sentBy: actor ?? null, roleLabel: "Driver" });
  const driver = result.toObject();
  delete (driver as Partial<IUser>).password;
  return driver;
};

export const bannedUserAndDriverFromDB = async (id: string, actor?: JwtPayload) => {
  if (!isObjectIdString(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid user id");
  }
  if (actor?.id && String(actor.id) === id) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You can't ban your own account");
  }
  const isExistUser = await User.findById(id).lean().select("isBanned role extraRoles county firstName lastName email");
  if (!isExistUser) {
    throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");
  }
  if (isExistUser.role === USER_ROLES.SUPER_ADMIN) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      " Super admin can't be banned!",
    );
  }
  // QA-17: a rider outside the user's Funding Sources is not found.
  if (isExistUser.role === USER_ROLES.USER) {
    await assertRiderInScope(await getDataScope(actor), id);
  }
  // Dispatchers manage riders and drivers, not other staff.
  if (
    actor?.role !== USER_ROLES.SUPER_ADMIN &&
    holdsRole(isExistUser, USER_ROLES.DISPATCHER)
  ) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "Only a super admin can ban a dispatcher",
    );
  }
  const user = await User.findByIdAndUpdate(
    id,
    { isBanned: !isExistUser.isBanned },
    { returnDocument: "after", projection: USER_HIDDEN_FIELDS },
  ).lean();
  if (!user) {
    throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");
  }
  invalidateStaffRecipients(); // a banned staff member stops getting staff notices
  // QA-14 N-11: the account owner and staff hear about the change.
  const bannedName =
    [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || user.email || "";
  void notify(user.isBanned ? "account.suspended" : "account.reactivated", {
    userId: user._id,
    entityType: user.role === USER_ROLES.DRIVER ? "driver" : user.role === USER_ROLES.USER ? "rider" : "user",
    entityId: user._id,
    countyId: user.role === USER_ROLES.USER ? (user as { county?: unknown }).county : undefined,
    actorId: actor?.id,
    vars: { name: bannedName },
    dedupeKey: `${user.isBanned ? "account.suspended" : "account.reactivated"}:${String(user._id)}:${Date.now()}`,
  });
  // A banned driver leaves the dispatch pool at once.
  if (user.isBanned && user.role === USER_ROLES.DRIVER) {
    try {
      // Loaded on use: driverduty imports this module (import cycle).
      const { endDutyIfOnDuty } = await import("../driverduty");
      await endDutyIfOnDuty(String(user._id));
    } catch (error) {
      errorLogger.error(`Failed to end duty for banned driver ${id}`, error);
    }
  }
  return user;
};

type DriverApplicationUpdate = Partial<
  Pick<
    IUser,
    | "firstName"
    | "middleName"
    | "lastName"
    | "dateOfBirth"
    | "contact"
    | "location"
  >
> & {
  driverData?: Partial<NonNullable<IUser["driverData"]>>;
  deletedLicenseImages?: string[];
  newLicenseImages?: string[];
};

// update the authenticated driver's pending application
export const updateDriverApplicationIntoDB = async (
  user: JwtPayload,
  payload: DriverApplicationUpdate,
) => {
  const driver = await User.findOne({
    _id: user.id,
    role: USER_ROLES.DRIVER,
  });

  if (!driver) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Driver application not found!");
  }

  const deletedImages = Array.isArray(payload.deletedLicenseImages)
    ? new Set(
        payload.deletedLicenseImages.filter(
          (image) => typeof image === "string",
        ),
      )
    : new Set<string>();
  const existingImages = (driver.driverData?.licenseImage ?? []).filter(
    (image) => !deletedImages.has(image),
  );
  const newImages = Array.isArray(payload.newLicenseImages)
    ? payload.newLicenseImages.filter((image) => typeof image === "string")
    : [];
  const licenseImage = [...new Set([...existingImages, ...newImages])];

  if (licenseImage.length > 10) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "A maximum of 10 license images is allowed",
    );
  }

  // Whitelist: the body used to be spread into $set as-is, so a driver could
  // send role=SUPER_ADMIN / isAdminVerifiedDriver=true / applicationStatus=approved.
  const personalData = pickFields(payload, DRIVER_APPLICATION_FIELDS);
  const driverData = pickFields(payload.driverData, DRIVER_APPLICATION_DATA_FIELDS);
  const currentDriverData = driver.toObject().driverData;
  // Sending the form again answers a "more information needed" request:
  // the application goes back into the review queue.
  const resubmitted = driver.applicationStatus === "info_requested";
  // QA-13: an application goes back for review only with the required
  // documents uploaded (both license sides), once that policy is on.
  if (resubmitted) {
    // Loaded on use: driverDocuments imports the user module.
    const { applicationSubmitBlockers } = await import("../driverDocuments");
    const missing = await applicationSubmitBlockers(String(driver._id));
    if (missing.length) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        `Upload these documents before sending your application: ${missing
          .map((req) => req.name)
          .join(", ")}`,
      );
    }
  }

  const result = await User.findByIdAndUpdate(
    driver._id,
    {
      $set: {
        ...personalData,
        driverData: {
          ...currentDriverData,
          ...driverData,
          licenseImage,
        },
        ...(resubmitted ? { applicationStatus: "pending" } : {}),
      },
      ...(resubmitted ? { $unset: { infoRequestNote: "" } } : {}),
    },
    { returnDocument: "after", runValidators: true },
  );

  if (!result) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Failed to update driver application",
    );
  }

  // Dispatch reviews applications: tell them one is waiting (new or
  // updated after a "more information" request). Approved / rejected
  // drivers editing their profile are not a new application.
  if (result.applicationStatus === "pending") {
    const name =
      [result.firstName, result.lastName].filter(Boolean).join(" ").trim() ||
      result.email ||
      "A driver";
    const at = result.get?.("updatedAt") ?? new Date();
    await notifyStaff({
      event: "driver_application.submitted",
      text: resubmitted
        ? `${name} updated their driver application`
        : `${name} submitted a driver application`,
      description: resubmitted
        ? "The requested information was added. The application is ready for review."
        : "A new driver application is ready for review.",
      entityType: "driver_application",
      entityId: String(result._id),
      sender: result._id,
      // One notice per submission (a later edit is a new submission).
      dedupeKey: `driver_application.submitted:${result._id}:${new Date(at).getTime()}`,
    });
    // QA-14 N-05: applicant confirmation + staff email (dashboard is the notice above).
    void notify("driver_application.received", {
      userId: result._id,
      entityType: "driver_application",
      entityId: result._id,
      vars: { name },
      dedupeKey: `driver_application.received:${result._id}:${new Date(at).getTime()}`,
    });
  }
  return result;
};
