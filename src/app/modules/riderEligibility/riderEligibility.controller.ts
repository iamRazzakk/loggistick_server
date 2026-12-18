import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { RiderEligibilityServices, StatusAction } from "./riderEligibility.service";

const ok = (res: Response, message: string, data: unknown, statusCode = StatusCodes.OK) =>
  sendResponse(res, { success: true, statusCode, message, data });

const list = catchAsync(async (req: Request, res: Response) => {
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
  ok(res, "Passenger added to the approved list", await RiderEligibilityServices.create(countyId, input, req.user), StatusCodes.CREATED);
});

const update = catchAsync(async (req: Request, res: Response) => {
  ok(res, "Passenger record updated", await RiderEligibilityServices.update(String(req.params.id), req.body, req.user));
});

const changeStatus = catchAsync(async (req: Request, res: Response) => {
  const { action, reason } = req.body as { action: StatusAction; reason?: string };
  ok(res, "Eligibility updated", await RiderEligibilityServices.changeStatus(String(req.params.id), action, reason, req.user));
});

const history = catchAsync(async (req: Request, res: Response) => {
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
  ok(res, "Approved Funding Sources retrieved", await RiderEligibilityServices.approvedFundingSources(userId));
});

/** Rider accounts that may be this approved passenger, with their differences. */
const candidates = catchAsync(async (req: Request, res: Response) => {
  const search = typeof req.query.search === "string" ? req.query.search : undefined;
  ok(res, "Possible rider accounts", await RiderEligibilityServices.reconcileCandidates(String(req.params.id), search));
});

const link = catchAsync(async (req: Request, res: Response) => {
  const { userId, reason } = req.body as { userId: string; reason: string };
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
