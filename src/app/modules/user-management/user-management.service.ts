import { assertFundingSourceAllowed, getDataScope } from "../../../helpers/dataScope";
import { assertRiderInScope } from "../user";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { IUser, User, sendAccountSetupLink, unusablePassword } from "../user";
import { USER_ROLES } from "../../../enums/user";
import { Types } from "mongoose";
import { errorLogger } from "../../../shared/logger";
import { JwtPayload } from "jsonwebtoken";
import {
  RiderEligibility,
  claimForUser,
  notifyEligibilityApproved,
  verifyForSignup,
} from "../riderEligibility";
import { notify } from "../notify";
import { County } from "../serviceAndTariff";
import { collectSystemLogChanges, SystemLogServices } from "../systemLog";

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
 * The account is verified immediately and the rider is emailed a single-use
 * link to set their own password (QA-19). Only whitelisted fields are taken from the request so the
 * caller cannot set role, ban state, driver data, etc.
 */
const createUserManagement = async (input: CreateRiderInput, actor?: JwtPayload) => {
  const email = input.email.trim().toLowerCase();
  const existing = await User.findOne({ email });
  if (existing) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "A user with this email already exists",
    );
  }

  const payload: Partial<IUser> = {
    firstName: input.firstName.trim(),
    lastName: input.lastName.trim(),
    email,
    contact: input.contact,
    role: USER_ROLES.USER,
    // QA-19: the rider sets their own password from the emailed link.
    password: unusablePassword(),
    verified: true,
  };
  // A made-up date of birth used to go in here when staff left it empty; it
  // then never matched the approved passenger record (QA-01 Rev4).
  if (input.dateOfBirth) payload.dateOfBirth = new Date(input.dateOfBirth);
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
  if (!payload.dateOfBirth) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Date of birth is required.");
  }
  // QA-17: staff limited to some Funding Sources add riders only under those
  // (no Funding Source = private pay, which needs that option).
  assertFundingSourceAllowed(await getDataScope(actor), payload.county ?? null);

  const result = await User.create(payload);
  if (eligibility && !(await claimForUser(eligibility._id, result._id))) {
    await User.deleteOne({ _id: result._id });
    throw new ApiError(
      StatusCodes.CONFLICT,
      "This Authorization ID is already linked to another account.",
    );
  }

  // The account already exists at this point; a mail-queue failure must not
  // turn a successful creation into an error response.
  let credentialsEmailSent = true;
  try {
    await sendAccountSetupLink(result, "rider", { sentBy: actor ?? null, roleLabel: "Rider" });
  } catch (error) {
    credentialsEmailSent = false;
    errorLogger.error("Failed to queue rider set-password email", error);
  }

  // QA-14 N-01 (rider gets the set-password email above; staff get the notice)
  // and N-03 when the record matched the approved passenger list.
  void notify("account.rider_registered", {
    userId: result._id,
    countyId: result.county,
    entityType: "rider",
    entityId: result._id,
    actorId: actor?.id,
    vars: { name: [result.firstName, result.lastName].filter(Boolean).join(" ") },
  });
  if (eligibility) await notifyEligibilityApproved(eligibility._id, result._id, eligibility.countyId, actor?.id);

  const rider = result.toObject();
  delete (rider as Partial<IUser>).password;

  return { ...rider, credentialsEmailSent };
};

/**
 * Admin/dispatcher turns "100% free" on or off for a rider. Only trips priced
 * after the change use the new value; an unpaid trip is also checked again when
 * the co-pay is collected.
 */
const updateRiderCoPayExempt = async (
  id: string,
  isCoPayExempt: boolean,
  actor?: JwtPayload,
) => {
  await assertRiderInScope(await getDataScope(actor), id, "Rider not found");
  const rider = await User.findOneAndUpdate(
    { _id: id, role: USER_ROLES.USER },
    { $set: { isCoPayExempt } },
    { returnDocument: "after" },
  )
    .select("firstName middleName lastName email isCoPayExempt")
    .lean();
  if (!rider) throw new ApiError(StatusCodes.NOT_FOUND, "Rider not found");
  return rider;
};

type UpdateRiderInput = {
  firstName?: string;
  middleName?: string;
  lastName?: string;
  contact?: string;
  dateOfBirth?: string;
  /** Funding Source id; "" clears it (private pay). */
  county?: string;
  authorizationID?: string;
};

const RIDER_EDIT_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "contact",
  "dateOfBirth",
  "county",
  "authorizationID",
] as const;

const ymd = (value: unknown) => {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
};

/**
 * Admin/dispatcher edits a rider's profile and Funding Source (QA-01/02 Rev4:
 * the Edit Rider screen used to save nothing). Changing the Funding Source,
 * Authorization ID, last name or date of birth runs the approved-list check
 * and links the matching record; a record of the same Funding Source that no
 * longer matches is unlinked, with history. Trips and payments stay.
 */
const updateRider = async (id: string, input: UpdateRiderInput, actor?: JwtPayload) => {
  const user = await User.findOne({ _id: id, role: USER_ROLES.USER });
  if (!user) throw new ApiError(StatusCodes.NOT_FOUND, "Rider not found");
  // QA-17: outside the user's Funding Sources = not found; a new Funding Source
  // (or private pay) must be inside the scope too.
  const scope = await getDataScope(actor);
  await assertRiderInScope(scope, id, "Rider not found");
  if (scope && input.county !== undefined) {
    assertFundingSourceAllowed(scope, input.county.trim() || null);
  }
  const before: Record<string, unknown> = {
    firstName: user.firstName,
    middleName: user.middleName ?? "",
    lastName: user.lastName,
    contact: user.contact,
    dateOfBirth: ymd(user.dateOfBirth),
    county: user.county ? String(user.county) : "",
    authorizationID: user.authorizationID ?? "",
  };

  const set: Record<string, unknown> = {};
  const unset: Record<string, ""> = {};
  for (const key of ["firstName", "middleName", "lastName", "contact"] as const) {
    if (input[key] === undefined) continue;
    const value = input[key]!.trim();
    if (value !== before[key]) set[key] = value;
  }
  if (input.dateOfBirth !== undefined && input.dateOfBirth.trim() !== before.dateOfBirth) {
    if (!input.dateOfBirth.trim())
      throw new ApiError(StatusCodes.BAD_REQUEST, "Date of birth is required.");
    set.dateOfBirth = new Date(`${input.dateOfBirth.trim().slice(0, 10)}T00:00:00.000Z`);
  }
  if (input.county !== undefined && input.county.trim() !== before.county) {
    const countyId = input.county.trim();
    if (countyId) {
      if (!(await County.exists({ _id: countyId })))
        throw new ApiError(StatusCodes.BAD_REQUEST, "Funding Source not found.");
      set.county = new Types.ObjectId(countyId);
    } else unset.county = "";
  }
  if (input.authorizationID !== undefined && input.authorizationID.trim() !== before.authorizationID) {
    const authId = input.authorizationID.trim();
    if (authId) set.authorizationID = authId;
    else unset.authorizationID = "";
  }

  const identityChanged = ["county", "authorizationID", "lastName", "dateOfBirth"].some(
    (k) => k in set || k in unset,
  );
  const countyId = "county" in unset ? "" : String(set.county ?? before.county);
  let linkedRecordId: Types.ObjectId | null = null;
  if (identityChanged && countyId) {
    const eligibility = await verifyForSignup({
      countyId,
      authorizationId: "authorizationID" in unset ? "" : (set.authorizationID ?? before.authorizationID),
      lastName: set.lastName ?? before.lastName,
      dateOfBirth: set.dateOfBirth ?? user.dateOfBirth,
      forUserId: user._id,
      byStaff: true,
    });
    if (eligibility) {
      linkedRecordId = eligibility._id;
      set.county = eligibility.countyId;
      set.authorizationID = eligibility.authorizationId;
      delete unset.authorizationID;
    }
  }

  if (!Object.keys(set).length && !Object.keys(unset).length) {
    return User.findById(user._id).select("-password").lean();
  }

  if (linkedRecordId && !(await claimForUser(linkedRecordId, user._id as Types.ObjectId))) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      "This Authorization ID is already linked to another account.",
    );
  }

  // Another record of this Funding Source still linked to the rider no
  // longer applies (e.g. Authorization ID 1212 replaced by 1211).
  if (identityChanged && countyId) {
    const stale = await RiderEligibility.find({
      countyId: new Types.ObjectId(countyId),
      linkedUserId: user._id,
      ...(linkedRecordId ? { _id: { $ne: linkedRecordId } } : {}),
    }).select("_id");
    const by = actor?.id && Types.ObjectId.isValid(String(actor.id)) ? new Types.ObjectId(String(actor.id)) : null;
    for (const rec of stale) {
      await RiderEligibility.updateOne(
        { _id: rec._id, linkedUserId: user._id },
        {
          $set: { linkedUserId: null, linkedAt: null },
          $push: {
            history: { at: new Date(), by, action: "unlinked", from: String(user._id), reason: "Rider profile edited by staff" },
          },
        },
      );
    }
  }

  const updated = await User.findOneAndUpdate(
    { _id: user._id },
    { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { returnDocument: "after", runValidators: true },
  )
    .select("-password")
    .lean();

  if (actor && updated) {
    const after: Record<string, unknown> = {
      firstName: updated.firstName,
      middleName: updated.middleName ?? "",
      lastName: updated.lastName,
      contact: updated.contact,
      dateOfBirth: ymd(updated.dateOfBirth),
      county: updated.county ? String(updated.county) : "",
      authorizationID: updated.authorizationID ?? "",
    };
    await SystemLogServices.createSystemLogIntoDB({
      actor,
      action: "UPDATE",
      module: "riders",
      entityType: "User",
      entityId: String(user._id),
      description: `Edited rider profile of ${updated.firstName ?? ""} ${updated.lastName ?? ""}`.trim(),
      changes: collectSystemLogChanges(before, after, [...RIDER_EDIT_FIELDS]),
    });
  }
  return updated;
};

export const UserManagementServices = {
  createUserManagement,
  updateRider,
  updateRiderCoPayExempt,
};
