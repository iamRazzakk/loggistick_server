import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { County } from "../serviceAndTariff/counties/counties.model";
import { FundingSources } from "./funding_sources.model";
import {
  AuthorizationStatus,
  FundingAuthorization,
} from "./funding_authorization.model";

/** Letters, digits and - _ . / only; 2–64 chars after normalizing. */
const CODE_PATTERN = /^[A-Z0-9][A-Z0-9\-_./]{1,63}$/;
const MAX_CODES_PER_REQUEST = 5000;
const INSERT_BATCH = 1000;

/**
 * Same text for "not found", "used", "revoked" and "expired" so the signup
 * endpoint cannot be used to discover which codes exist.
 */
export const INVALID_AUTHORIZATION_MESSAGE =
  "Invalid authorization ID for the selected county. Please check the ID or contact your provider.";

export const normalizeAuthorizationCode = (value: unknown) =>
  String(value ?? "")
    .trim()
    .toUpperCase();

const assertFundingSource = async (fundingSourceId: string) => {
  if (!Types.ObjectId.isValid(fundingSourceId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid funding source id");
  }
  const exists = await FundingSources.exists({
    _id: fundingSourceId,
    isDeleted: false,
  });
  if (!exists) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Funding source not found");
  }
  return new Types.ObjectId(fundingSourceId);
};

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

const addAuthorizations = async (
  fundingSourceId: string,
  payload: { codes: string[]; expiresAt?: string | null; note?: string },
  adminId?: string,
) => {
  const fsId = await assertFundingSource(fundingSourceId);
  if (payload.codes.length > MAX_CODES_PER_REQUEST) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `At most ${MAX_CODES_PER_REQUEST} authorization IDs per request`,
    );
  }

  const invalid: string[] = [];
  const unique = new Set<string>();
  for (const raw of payload.codes) {
    const code = normalizeAuthorizationCode(raw);
    if (!code) continue;
    if (!CODE_PATTERN.test(code)) invalid.push(code);
    else unique.add(code);
  }
  const codes = [...unique];

  const existing = await FundingAuthorization.find({
    fundingSourceId: fsId,
    code: { $in: codes },
  })
    .select("code")
    .lean();
  const existingSet = new Set(existing.map((row) => row.code));
  const fresh = codes.filter((code) => !existingSet.has(code));
  const duplicates = codes.filter((code) => existingSet.has(code));

  const expiresAt = payload.expiresAt ? new Date(payload.expiresAt) : null;
  const createdBy =
    adminId && Types.ObjectId.isValid(adminId) ? new Types.ObjectId(adminId) : null;

  let added = 0;
  for (let i = 0; i < fresh.length; i += INSERT_BATCH) {
    const docs = fresh.slice(i, i + INSERT_BATCH).map((code) => ({
      fundingSourceId: fsId,
      code,
      status: "active" as const,
      expiresAt,
      note: payload.note?.trim() || undefined,
      createdBy,
    }));
    try {
      const inserted = await FundingAuthorization.insertMany(docs, {
        ordered: false,
      });
      added += inserted.length;
    } catch (error: any) {
      // A concurrent request may have inserted some of the same codes.
      added += error?.insertedDocs?.length ?? error?.result?.insertedCount ?? 0;
      if (error?.code !== 11000 && !error?.writeErrors) throw error;
    }
  }

  return { added, duplicates, invalid };
};

const listAuthorizations = async (
  fundingSourceId: string,
  query: Record<string, unknown>,
) => {
  const fsId = await assertFundingSource(fundingSourceId);
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 20));

  const filter: Record<string, unknown> = { fundingSourceId: fsId };
  const status = String(query.status ?? "");
  if (["active", "used", "revoked"].includes(status)) filter.status = status;
  const search = normalizeAuthorizationCode(query.search);
  if (search) {
    filter.code = {
      $regex: `^${search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    };
  }

  const [rows, total, counts] = await Promise.all([
    FundingAuthorization.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate("assignedUserId", "firstName middleName lastName email")
      .select("-__v")
      .lean(),
    FundingAuthorization.countDocuments(filter),
    FundingAuthorization.aggregate<{ _id: AuthorizationStatus; count: number }>([
      { $match: { fundingSourceId: fsId } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
  ]);

  const summary = { active: 0, used: 0, revoked: 0, total: 0 };
  for (const row of counts) {
    summary[row._id] = row.count;
    summary.total += row.count;
  }

  return {
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
    summary,
    data: rows,
  };
};

const updateAuthorization = async (
  fundingSourceId: string,
  authorizationId: string,
  payload: { status?: "active" | "revoked"; note?: string; expiresAt?: string | null },
) => {
  const fsId = await assertFundingSource(fundingSourceId);
  if (!Types.ObjectId.isValid(authorizationId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid authorization id");
  }
  const doc = await FundingAuthorization.findOne({
    _id: authorizationId,
    fundingSourceId: fsId,
  });
  if (!doc) throw new ApiError(StatusCodes.NOT_FOUND, "Authorization ID not found");

  if (payload.status === "revoked") doc.status = "revoked";
  // Re-activating an assigned code gives it back to the same rider.
  if (payload.status === "active") {
    doc.status = doc.assignedUserId ? "used" : "active";
  }
  if (payload.note !== undefined) doc.note = payload.note.trim();
  if (payload.expiresAt !== undefined) {
    doc.expiresAt = payload.expiresAt ? new Date(payload.expiresAt) : null;
  }
  await doc.save();
  return doc.toObject();
};

const deleteAuthorization = async (
  fundingSourceId: string,
  authorizationId: string,
) => {
  const fsId = await assertFundingSource(fundingSourceId);
  if (!Types.ObjectId.isValid(authorizationId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid authorization id");
  }
  const doc = await FundingAuthorization.findOne({
    _id: authorizationId,
    fundingSourceId: fsId,
  }).lean();
  if (!doc) throw new ApiError(StatusCodes.NOT_FOUND, "Authorization ID not found");
  if (doc.assignedUserId) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "This authorization ID is assigned to a rider. Revoke it instead of deleting.",
    );
  }
  await FundingAuthorization.deleteOne({ _id: doc._id });
  return doc;
};

/* ------------------------------------------------------------------ */
/* Rider signup / profile                                              */
/* ------------------------------------------------------------------ */

const fundingSourceIdOfCounty = async (countyId: unknown) => {
  if (!countyId || !Types.ObjectId.isValid(String(countyId))) return null;
  const county = await County.findById(countyId)
    .select("fundingSourceId eligibility.authorizationIdRequired")
    .lean<{
      fundingSourceId?: Types.ObjectId | null;
      eligibility?: { authorizationIdRequired?: boolean };
    } | null>();
  if (!county) return null;
  return {
    fundingSourceId: county.fundingSourceId ?? null,
    required: Boolean(county.eligibility?.authorizationIdRequired),
  };
};

export type AuthorizationClaim = {
  /** Normalized code to store on the user ("" when none was given). */
  code: string;
  /** Claimed record, or null when the source has no ID list yet. */
  authorizationId: Types.ObjectId | null;
};

/**
 * Validates the rider's authorization ID against the funding source of
 * `countyId` and, when valid, marks it used by `userId` in one atomic update
 * so two signups can never take the same code.
 *
 * Verification is enforced only once the funding source has at least one ID
 * uploaded; before that the old behavior applies (required → must not be
 * empty). Call `releaseAuthorization` if creating/updating the user fails.
 */
const claimAuthorization = async (input: {
  countyId: unknown;
  code: unknown;
  userId: Types.ObjectId;
}): Promise<AuthorizationClaim> => {
  const code = normalizeAuthorizationCode(input.code);
  const county = await fundingSourceIdOfCounty(input.countyId);

  if (!county) return { code, authorizationId: null };

  const listEnabled = county.fundingSourceId
    ? Boolean(
        await FundingAuthorization.exists({ fundingSourceId: county.fundingSourceId }),
      )
    : false;

  if (!code) {
    if (county.required) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "Authorization ID is required for the selected county.",
      );
    }
    return { code, authorizationId: null };
  }

  if (!listEnabled) return { code, authorizationId: null };

  if (!CODE_PATTERN.test(code)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, INVALID_AUTHORIZATION_MESSAGE);
  }

  const now = new Date();
  const claimed = await FundingAuthorization.findOneAndUpdate(
    {
      fundingSourceId: county.fundingSourceId,
      code,
      status: "active",
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    },
    { $set: { status: "used", assignedUserId: input.userId, usedAt: now } },
    { new: true },
  )
    .select("_id")
    .lean();

  if (!claimed) {
    throw new ApiError(StatusCodes.BAD_REQUEST, INVALID_AUTHORIZATION_MESSAGE);
  }
  return { code, authorizationId: claimed._id as Types.ObjectId };
};

/** Undo a claim when the user could not be saved. */
const releaseAuthorization = async (
  authorizationId: Types.ObjectId | null,
  userId: Types.ObjectId,
) => {
  if (!authorizationId) return;
  await FundingAuthorization.updateOne(
    { _id: authorizationId, assignedUserId: userId, status: "used" },
    { $set: { status: "active", assignedUserId: null, usedAt: null } },
  );
};

/**
 * Booking-time check: a rider whose verified ID was revoked or expired by the
 * admin may not book new trips. Legacy riders without a verified ID pass.
 */
const getRiderAuthorizationProblem = async (
  fundingAuthorizationId: unknown,
  userId: unknown,
): Promise<string | null> => {
  if (!fundingAuthorizationId) return null;
  const auth = await FundingAuthorization.findById(fundingAuthorizationId)
    .select("status assignedUserId expiresAt")
    .lean();
  if (
    !auth ||
    auth.status !== "used" ||
    String(auth.assignedUserId) !== String(userId)
  ) {
    return "Authorization ID has been revoked. Please contact your provider.";
  }
  if (auth.expiresAt && auth.expiresAt.getTime() <= Date.now()) {
    return "Authorization ID has expired. Please contact your provider.";
  }
  return null;
};

export const FundingAuthorizationServices = {
  addAuthorizations,
  listAuthorizations,
  updateAuthorization,
  deleteAuthorization,
  claimAuthorization,
  releaseAuthorization,
  getRiderAuthorizationProblem,
};
