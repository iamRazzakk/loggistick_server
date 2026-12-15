import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import multer from "multer";
import { NextFunction, Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { errorLogger } from "../../../shared/logger";
import { scanUploadedFiles, deleteUploadedFiles } from "../../../helpers/fileSecurity";
import { stripMongoOperators } from "../../middlewares/sanitizeMongo";
import { stripDangerousHtml } from "../../middlewares/sanitizeInput";
import { MAX_DOCUMENT_BYTES, MIME_BY_EXTENSION } from "./driverDocuments.constants";
import { secureUploadRoot } from "./driverDocuments.service";

/**
 * Driver documents are saved outside the public uploads folder (no static
 * URL) under a random name, checked for malware, and opened only through
 * the authenticated file route.
 */
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const dir = secureUploadRoot();
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${randomBytes(12).toString("hex")}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_DOCUMENT_BYTES, files: 2 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!MIME_BY_EXTENSION[ext]) {
      return cb(new ApiError(StatusCodes.BAD_REQUEST, "Upload a JPG, PNG or PDF file"));
    }
    cb(null, true);
  },
}).fields([
  { name: "front", maxCount: 1 },
  { name: "back", maxCount: 1 },
  { name: "file", maxCount: 1 },
]);

export const documentUpload = (req: Request, res: Response, next: NextFunction) =>
  upload(req, res, async (err?: unknown) => {
    if (err) {
      await deleteUploadedFiles(req.files as never);
      if (err instanceof multer.MulterError) {
        const message =
          err.code === "LIMIT_FILE_SIZE"
            ? "Each file can be at most 20 MB"
            : err.code === "LIMIT_UNEXPECTED_FILE"
              ? "Upload files as front, back or file"
              : err.message;
        return next(new ApiError(StatusCodes.BAD_REQUEST, message));
      }
      return next(err);
    }
    try {
      await scanUploadedFiles(req.files as never);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unsafe file";
      errorLogger.warn(`Blocked unsafe driver document from user ${req.user?.id ?? "?"}: ${reason}`);
      return next(new ApiError(StatusCodes.BAD_REQUEST, `File rejected — ${reason}`));
    }
    req.body = stripDangerousHtml(stripMongoOperators(req.body ?? {}));
    next();
  });
