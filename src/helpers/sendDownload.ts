import { Response } from "express";
import { StatusCodes } from "http-status-codes";
import { ExportFile } from "../shared/tabularExport";

/**
 * Content-Disposition value that can't be broken out of: an ASCII fallback
 * (no quotes, backslashes, control chars) plus the RFC 5987 UTF-8 name.
 */
const contentDisposition = (filename: string) => {
  const ascii =
    filename
      .replace(/[\r\n"\\]/g, "")
      .replace(/[^\x20-\x7e]/g, "_")
      .trim() || "download";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(
    filename.replace(/[\r\n]/g, ""),
  )}`;
};

export const sendDownload = (res: Response, file: ExportFile) => {
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Disposition", contentDisposition(file.filename));
  res.status(StatusCodes.OK).send(file.buffer);
};
