import { NextFunction, Request, Response } from "express";
import { parseBody } from "../../util/parse";
import { stripMongoOperators } from "./sanitizeMongo";

export const parseRequestBody =
  () => (req: Request, _res: Response, next: NextFunction) => {
    try {
      // Multipart routes send JSON inside a string field (e.g. `data`), so the
      // global sanitizer saw only a string. Strip operators / __proto__ again
      // now that it is an object.
      req.body = stripMongoOperators(parseBody(req.body));
      next();
    } catch (error) {
      next(error);
    }
  };
