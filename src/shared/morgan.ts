import { Request, Response } from "express";
import morgan from "morgan";
import config from "../config";
import { errorLogger, logger } from "./logger";
morgan.token(
  "message",
  (req: Request, res: Response) => res?.locals.errorMessage || "",
);
morgan.token("remote-addr", (req: Request) => {
  const raw = req.socket?.remoteAddress || req.ip || "";
  return raw.replace(/^::ffff:/, "");
});
// Query params that carry secrets: never written to the log files.
const SECRET_PARAMS =
  /^(?:token|access_?token|refresh_?token|otp|code|one_?time_?code|password|secret|session_id|key|api_?key|signature)$/i;

/** "/reset?token=abc&page=2" -> "/reset?token=[REDACTED]&page=2". */
export const redactUrl = (url: string) => {
  const q = url.indexOf("?");
  if (q === -1) return url;
  const query = url
    .slice(q + 1)
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      const name = eq === -1 ? pair : pair.slice(0, eq);
      let decoded = name;
      try {
        decoded = decodeURIComponent(name);
      } catch {
        /* keep raw name */
      }
      return eq !== -1 && SECRET_PARAMS.test(decoded) ? `${name}=[REDACTED]` : pair;
    })
    .join("&");
  return `${url.slice(0, q)}?${query}`;
};
morgan.token("safe-url", (req: Request) => redactUrl(req.originalUrl || req.url || ""));

const getIpFormat = () =>
  config.node_env === "development" ? ":remote-addr - " : "";
const successResponseFormat = `${getIpFormat()}:method :safe-url :status - :response-time ms`;
const errorResponseFormat = `${getIpFormat()}:method :safe-url :status - :response-time ms`;
const successHandler = morgan(successResponseFormat, {
  skip: (req: Request, res: Response) => res.statusCode >= 400,
  stream: { write: (message: string) => logger.info(message.trim()) },
});
const errorHandler = morgan(errorResponseFormat, {
  skip: (req: Request, res: Response) => res.statusCode < 400,
  stream: { write: (message: string) => errorLogger.error(message.trim()) },
});
export const Morgan = { successHandler, errorHandler };
