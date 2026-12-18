import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { RiderEligibilityServices, StatusAction } from "./riderEligibility.service";
import { RiderEligibility } from "./riderEligibility.model";
import { Types } from "mongoose";
import { JwtPayload } from "jsonwebtoken";
import {
  assertFundingSourceAllowed,
  assertRecordInScope,
  getDataScope,
  isFundingSourceInScope,
} from "../../../helpers/dataScope";
import { assertRiderInScope, riderScopeFilter } from "../user";
import { User } from "../user";
import ApiError from "../../../errors/ApiErrors";

/**
 * QA-17: an approved record of a Funding Source outside the user's scope reads
 * as not found. Invalid ids fall through to the service's own 400.
 */
const assertRecordIdInScope = async (id: string, user: JwtPayload) => {
  const scope = await getDataScope(user);
  if (!scope || !Types.ObjectId.isValid(id)) return scope;
  const rec = await RiderEligibility.findById(id).select("countyId").lean();
  if (rec) assertRecordInScope(scope, rec.countyId, "Eligibility record not found.");
  return scope;
};

/**
 * Riders a scoped user may link to a record: their own riders, plus riders with
 * no Funding Source yet (a new sign-up waiting to be linked).
 */
const linkableRiderIds = async (scope: Awaited<ReturnType<typeof getDataScope>>, ids: unknown[]) => {
  if (!scope) return null;
  const rows = await User.find({
    _id: { $in: ids.filter((id) => Types.ObjectId.isValid(String(id))) },
    $or: [await riderScopeFilter(scope), { county: { $in: [null] } }],
  })
    .select("_id")
    .lean();
  return new Set(rows.map((r) => String(r._id)));
};

const ok = (res: Response, message: string, data: unknown, statusCode = StatusCodes.OK) =>
  sendResponse(res, { success: true, statusCode, message, data });

const list = catchAsync(async (req: Request, res: Response) => {
  assertRecordInScope(
    await getDataScope(req.user),
    String(req.query.countyId ?? "") || null,
    "Funding Source not found.",
  );
  const result = await RiderEligibilityServices.list(req.query as Record<string, unknown>);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Approved passengers retrieved successfully",
    pagination: result.meta,
    data: { rows: result.data, counts: result.counts },
  });
});

const create = catchAsync(async (req: Request, res: Response) => {
  const { countyId, ...input } = req.body;
  assertFundingSourceAllowed(await getDataScope(req.user), countyId || null);
  ok(res, "Passenger added to the approved list", await RiderEligibilityServices.create(countyId, input, req.user), StatusCodes.CREATED);
});

const update = catchAsync(async (req: Request, res: Response) => {
  await assertRecordIdInScope(String(req.params.id), req.user);
  ok(res, "Passenger record updated", await RiderEligibilityServices.update(String(req.params.id), req.body, req.user));
});

const changeStatus = catchAsync(async (req: Request, res: Response) => {
  const { action, reason } = req.body as { action: StatusAction; reason?: string };
  await assertRecordIdInScope(String(req.params.id), req.user);
  ok(res, "Eligibility updated", await RiderEligibilityServices.changeStatus(String(req.params.id), action, reason, req.user));
});

const history = catchAsync(async (req: Request, res: Response) => {
  await assertRecordIdInScope(String(req.params.id), req.user);
  ok(res, "History retrieved", await RiderEligibilityServices.history(String(req.params.id)));
});

/** multipart: file (.xlsx/.csv), countyId, commit ("true" saves), mapping (JSON, optional). */
const importFile = catchAsync(async (req: Request, res: Response) => {
  let mapping: Record<string, string> | undefined;
  if (typeof req.body?.mapping === "string" && req.body.mapping.trim()) {
    try {
      const parsed = JSON.parse(req.body.mapping);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) mapping = parsed;
    } catch {
      mapping = undefined;
    }
  }
  assertFundingSourceAllowed(await getDataScope(req.user), String(req.body?.countyId ?? "") || null);
  const result = await RiderEligibilityServices.importFile(
    String(req.body?.countyId ?? ""),
    req.file,
    { commit: String(req.body?.commit) === "true", mapping },
    req.user,
  );
  ok(res, result.committed ? "Approved passenger list imported" : "Import preview", result);
});

const approvedSources = catchAsync(async (req: Request, res: Response) => {
  const userId = req.params.userId ? String(req.params.userId) : String(req.user.id);
  // QA-17: staff see only their riders, and only their Funding Sources' approvals.
  const scope = await getDataScope(req.user);
  await assertRiderInScope(scope, userId);
  const sources = await RiderEligibilityServices.approvedFundingSources(userId);
  ok(
    res,
    "Approved Funding Sources retrieved",
    sources.filter((s) => isFundingSourceInScope(scope, s.countyId)),
  );
});

/** Rider accounts that may be this approved passenger, with their differences. */
const candidates = catchAsync(async (req: Request, res: Response) => {
  const search = typeof req.query.search === "string" ? req.query.search : undefined;
  const scope = await assertRecordIdInScope(String(req.params.id), req.user);
  const result = await RiderEligibilityServices.reconcileCandidates(String(req.params.id), search);
  const allowed = await linkableRiderIds(
    scope,
    result.candidates.map((c: { _id: unknown }) => c._id),
  );
  ok(
    res,
    "Possible rider accounts",
    allowed
      ? { ...result, candidates: result.candidates.filter((c: { _id: unknown }) => allowed.has(String(c._id))) }
      : result,
  );
});

const link = catchAsync(async (req: Request, res: Response) => {
  const { userId, reason } = req.body as { userId: string; reason: string };
  const scope = await assertRecordIdInScope(String(req.params.id), req.user);
  const allowed = await linkableRiderIds(scope, [userId]);
  if (allowed && !allowed.has(String(userId))) {
    throw new ApiError(StatusCodes.NOT_FOUND, "User doesn't exist!");
  }
  ok(res, "Rider account linked", await RiderEligibilityServices.linkRider(String(req.params.id), userId, reason, req.user));
});

export const RiderEligibilityController = {
  candidates,
  link,
  list,
  create,
  update,
  changeStatus,
  history,
  importFile,
  approvedSources,
};
