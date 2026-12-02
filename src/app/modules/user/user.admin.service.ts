/** Admin actions: create drivers, ban users, review driver applications. */
import { IUser } from "./user.interface";
import { JwtPayload } from "jsonwebtoken";
import { User } from "./user.model";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { emailTemplate } from "../../../shared/emailTemplate";
import { randomUUID } from "crypto";
import { emailQueue } from "../../../queue/email.queue";
import { USER_ROLES } from "../../../enums/user";
import {
  DRIVER_DATA_FIELDS,
  ADMIN_DRIVER_FIELDS,
  DRIVER_APPLICATION_FIELDS,
  DRIVER_APPLICATION_DATA_FIELDS,
  pickFields,
} from "./user.fields";
import { USER_HIDDEN_FIELDS, isObjectIdString } from "./user.query";

const MIN_PASSWORD_LENGTH = 8;

export const createDriverAsAdminIntoDB = async (payload: IUser) => {
  if (!payload.password || String(payload.password).length < MIN_PASSWORD_LENGTH) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
    );
  }
  // role is always DRIVER here — never taken from the body.
  const result = await User.create({
    ...pickFields(payload, ADMIN_DRIVER_FIELDS),
    driverData: pickFields(payload.driverData, DRIVER_DATA_FIELDS),
    role: USER_ROLES.DRIVER,
    verified: true,
    isAdminVerifiedDriver: true,
    applicationStatus: "approved",
  });
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to create driver");
  }
  // send email
  const createAccountTemplate = emailTemplate.driverCreated({
    email: result.email!,
    password: payload.password!,
    firstName: result.firstName,
    lastName: result.lastName,
    middleName: result.middleName ?? "",
  });
  const emailData = {
    jobId: randomUUID(),
    to: createAccountTemplate.to,
    subject: createAccountTemplate.subject,
    html: createAccountTemplate.html,
    type: "create_account",
  };
  await emailQueue.add("send-email", emailData);
  return result;
};

export const bannedUserAndDriverFromDB = async (id: string, actor?: JwtPayload) => {
  if (!isObjectIdString(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid user id");
  }
  if (actor?.id && String(actor.id) === id) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You can't ban your own account");
  }
  const isExistUser = await User.findById(id).lean().select("isBanned role");
  if (!isExistUser) {
    throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");
  }
  if (isExistUser.role === USER_ROLES.SUPER_ADMIN) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      " Super admin can't be banned!",
    );
  }
  // Dispatchers manage riders and drivers, not other staff.
  if (
    actor?.role !== USER_ROLES.SUPER_ADMIN &&
    isExistUser.role === USER_ROLES.DISPATCHER
  ) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "Only a super admin can ban a dispatcher",
    );
  }
  const user = await User.findByIdAndUpdate(
    id,
    { isBanned: !isExistUser.isBanned },
    { new: true, projection: USER_HIDDEN_FIELDS },
  ).lean();
  if (!user) {
    throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");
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
      },
    },
    { new: true, runValidators: true },
  );

  if (!result) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Failed to update driver application",
    );
  }
  return result;
};
