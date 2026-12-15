import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { IUser, User } from "../user";
import { USER_ROLES } from "../../../enums/user";
import crypto from "crypto";
import { Types } from "mongoose";
import { generateDateOfBirth } from "../../../util/generateDateOfBirth";
import { emailTemplate } from "../../../shared/emailTemplate";
import { emailHelper } from "../../../helpers/emailHelper";
import { errorLogger } from "../../../shared/logger";
import { claimForUser, verifyForSignup } from "../riderEligibility";

const generateLoggPassword = () => {
  const randomValue = crypto.randomInt(100000, 1000000);
  return `logg${randomValue}`;
};

type CreateRiderInput = {
  firstName: string;
  middleName?: string;
  lastName: string;
  email: string;
  contact: string;
  dateOfBirth?: string;
  authorizationID?: string;
  location?: string;
  homeAddress?: { address: string; coordinates?: [number, number] };
  county?: string;
  /** 100% free rider: no co-pay, no card needed at login. */
  isCoPayExempt?: boolean;
};

/**
 * Admin/dispatcher creates a rider account (role USER).
 * The account is verified immediately and the login credentials are emailed
 * to the rider. Only whitelisted fields are taken from the request so the
 * caller cannot set role, ban state, driver data, etc.
 */
const createUserManagement = async (input: CreateRiderInput) => {
  const email = input.email.trim().toLowerCase();
  const existing = await User.findOne({ email });
  if (existing) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "A user with this email already exists",
    );
  }

  const generatedPassword = generateLoggPassword();
  const payload: Partial<IUser> = {
    firstName: input.firstName.trim(),
    lastName: input.lastName.trim(),
    email,
    contact: input.contact,
    role: USER_ROLES.USER,
    password: generatedPassword,
    verified: true,
    dateOfBirth: input.dateOfBirth
      ? new Date(input.dateOfBirth)
      : generateDateOfBirth(),
  };
  if (input.middleName?.trim()) payload.middleName = input.middleName.trim();
  if (input.location?.trim()) payload.location = input.location.trim();
  if (input.homeAddress?.address?.trim()) {
    payload.homeAddress = {
      address: input.homeAddress.address.trim(),
      ...(input.homeAddress.coordinates
        ? { coordinates: input.homeAddress.coordinates }
        : {}),
    };
  }
  if (input.county) payload.county = new Types.ObjectId(input.county);
  if (input.isCoPayExempt) payload.isCoPayExempt = true;

  if (input.authorizationID?.trim()) {
    payload.authorizationID = input.authorizationID.trim();
  }

  // QA-01/02: same approved-list check as rider sign-up. The Funding Source
  // and ID come from the matching record; its date of birth is used when
  // staff left that field empty.
  const eligibility = await verifyForSignup({
    countyId: input.county,
    authorizationId: input.authorizationID,
    lastName: input.lastName,
    dateOfBirth: input.dateOfBirth,
    byStaff: true,
  });
  if (eligibility) {
    payload.county = eligibility.countyId;
    payload.authorizationID = eligibility.authorizationId;
    if (!input.dateOfBirth && eligibility.dateOfBirth)
      payload.dateOfBirth = new Date(`${eligibility.dateOfBirth}T00:00:00.000Z`);
  }

  const result = await User.create(payload);
  if (eligibility && !(await claimForUser(eligibility._id, result._id))) {
    await User.deleteOne({ _id: result._id });
    throw new ApiError(
      StatusCodes.CONFLICT,
      "This Authorization ID is already linked to another account.",
    );
  }

  const name =
    `${result.firstName} ${result.middleName ? result.middleName + " " : ""}${result.lastName}`.trim();

  // The account already exists at this point; a mail-queue failure must not
  // turn a successful creation into an error response.
  let credentialsEmailSent = true;
  try {
    const credentialsEmail = emailTemplate.userCredentials({
      name,
      email: result.email,
      password: generatedPassword,
    });
    await emailHelper.sendEmail(credentialsEmail);
  } catch (error) {
    credentialsEmailSent = false;
    errorLogger.error("Failed to queue rider credentials email", error);
  }

  const rider = result.toObject();
  delete (rider as Partial<IUser>).password;

  return { ...rider, credentialsEmailSent };
};

/**
 * Admin/dispatcher turns "100% free" on or off for a rider. Only trips priced
 * after the change use the new value; an unpaid trip is also checked again when
 * the co-pay is collected.
 */
const updateRiderCoPayExempt = async (id: string, isCoPayExempt: boolean) => {
  const rider = await User.findOneAndUpdate(
    { _id: id, role: USER_ROLES.USER },
    { $set: { isCoPayExempt } },
    { new: true },
  )
    .select("firstName middleName lastName email isCoPayExempt")
    .lean();
  if (!rider) throw new ApiError(StatusCodes.NOT_FOUND, "Rider not found");
  return rider;
};

export const UserManagementServices = {
  createUserManagement,
  updateRiderCoPayExempt,
};
