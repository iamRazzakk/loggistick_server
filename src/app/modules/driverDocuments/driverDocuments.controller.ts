import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import { DriverDocumentServices, IncomingFile } from "./driverDocuments.service";

const ok = (res: Response, message: string, data: unknown, statusCode = StatusCodes.OK) =>
  sendResponse(res, { success: true, statusCode, message, data });

const filesOf = (req: Request): IncomingFile[] =>
  req.files && !Array.isArray(req.files) ? Object.values(req.files).flat() : [];

export const DriverDocumentController = {
  categories: catchAsync(async (req: Request, res: Response) => {
    ok(res, "Document categories", await DriverDocumentServices.listCategories(req.query.includeArchived === "true"));
  }),
  createCategory: catchAsync(async (req: Request, res: Response) => {
    ok(res, "Category added", await DriverDocumentServices.createCategory(req.body ?? {}, req.user), StatusCodes.CREATED);
  }),
  updateCategory: catchAsync(async (req: Request, res: Response) => {
    ok(res, "Category updated", await DriverDocumentServices.updateCategory(String(req.params.id), req.body ?? {}, req.user));
  }),
  archiveCategory: catchAsync(async (req: Request, res: Response) => {
    ok(res, "Category removed. Uploaded documents are kept.", await DriverDocumentServices.archiveCategory(String(req.params.id), req.user));
  }),
  policy: catchAsync(async (_req: Request, res: Response) => {
    ok(res, "Document policy", await DriverDocumentServices.getPolicy());
  }),
  updatePolicy: catchAsync(async (req: Request, res: Response) => {
    ok(res, "Document policy updated", await DriverDocumentServices.updatePolicy(req.body ?? {}, req.user));
  }),
  mine: catchAsync(async (req: Request, res: Response) => {
    ok(res, "Your documents", await DriverDocumentServices.myDocuments(String(req.user.id)));
  }),
  upload: catchAsync(async (req: Request, res: Response) => {
    ok(
      res,
      "Document uploaded. It will be reviewed.",
      await DriverDocumentServices.uploadDocument(String(req.user.id), String(req.params.category), filesOf(req), req.body ?? {}, req.user),
      StatusCodes.CREATED,
    );
  }),
  forDriver: catchAsync(async (req: Request, res: Response) => {
    ok(res, "Driver documents", await DriverDocumentServices.driverDocumentsForStaff(String(req.params.driverId)));
  }),
  review: catchAsync(async (req: Request, res: Response) => {
    ok(res, "Document reviewed", await DriverDocumentServices.reviewDocument(String(req.params.id), req.body ?? {}, req.user));
  }),
  file: catchAsync(async (req: Request, res: Response) => {
    const file = await DriverDocumentServices.openFile(String(req.params.id), String(req.params.side), req.user);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", file.mimeType);
    res.setHeader("Content-Disposition", `inline; filename="${file.originalName.replace(/[^\w.\- ]/g, "_")}"`);
    res.sendFile(file.fullPath);
  }),
};
