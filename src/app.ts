import express, { Request, Response } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import compression from "compression";
import { StatusCodes } from "http-status-codes";
import { Morgan } from "./shared/morgan";
import globalErrorHandler from "./app/middlewares/globalErrorHandler";

import helmet from "helmet";
import { apiLimiter, mapsLimiter } from "./services/rate-limiter";
import { MapsRoutes } from "./app/modules/maps";
import router from "./app/routes";
import sanitizeMongo from "./app/middlewares/sanitizeMongo";
import sanitizeInput from "./app/middlewares/sanitizeInput";
import handleStripeWebhook from "./helpers/handleStripeWebhook";
import { corsOrigins } from "./config/corsOrigins";
const app = express();
const CORS_MAX_AGE = 7200;

// Behind a reverse proxy / dev tunnel every request comes from the proxy's IP,
// so the rate limiter would count ALL users as one client. TRUST_PROXY=1
// (number of proxy hops) makes req.ip the real client. Off by default: with
// no proxy in front, trusting X-Forwarded-For lets clients fake their IP.
const trustProxy = process.env.TRUST_PROXY?.trim();
if (trustProxy) {
  const hops = trustProxy === "true" ? 1 : Number(trustProxy);
  app.set("trust proxy", Number.isInteger(hops) && hops >= 0 ? hops : trustProxy);
}

//! stripe
app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  handleStripeWebhook,
);

// morgan
app.use(Morgan.successHandler);
app.use(Morgan.errorHandler);
app.disable("x-powered-by");
// Allow the admin dashboard (a different site, e.g. another dev-tunnel port)
// to embed /image/... files; helmet's default "same-origin" blocks them.
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
// CORS: CORS_ORIGINS (+ the dev-tunnel dashboard, see config/corsOrigins)
// → only those sites may call the API with cookies. If it is not set, any
// site may call the API but browsers won't send cookies (Bearer still works;
// mobile apps are not affected by CORS).
// maxAge: browsers keep the CORS check of a URL for 2 hours (Chrome's limit);
// without it Chrome repeats it after 5 s, one more round trip per request.
app.use(
  cors(
    corsOrigins.length
      ? { origin: corsOrigins, credentials: true, maxAge: CORS_MAX_AGE }
      : { origin: true, credentials: false, maxAge: CORS_MAX_AGE },
  ),
);
// QA 24 Dec 2026: trip lists went out uncompressed (nginx only gzips HTML), so
// the first load waited on the download; a repeat was a small 304.
app.use(compression());
app.use(cookieParser());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Strip MongoDB operators ($ne, $set, …) from body/query (NoSQL injection)
app.use(sanitizeMongo);
// Strip injected scripts (<script>, onerror=, javascript:) from text input
app.use(sanitizeInput);

//file retrieve: no dotfiles and no directory index pages.
const STATIC_OPTIONS = { dotfiles: "deny" as const, index: false as const };
app.use(express.static("uploads", STATIC_OPTIONS));
app.use(express.static("public", STATIC_OPTIONS));

// express-session removed: nothing reads req.session, and it ran with a
// hard-coded secret.

// Dashboard Google Maps proxy (address search, reverse geocode, routes): many
// small calls while a dispatcher types or scrolls a trip list, so it has its own
// limit instead of eating the general 200 / 15 min budget.
app.use("/api/v1/maps", mapsLimiter, MapsRoutes);
app.use("/api/v1", apiLimiter, router);

app.get("/", (_req: Request, res: Response) => {
  const currentTime = new Date().toLocaleString();

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Server Running</title>
      <style>
        body {
          font-family: Arial, sans-serif;
          background: #222;
          color: white;
          text-align: center;
          padding: 100px;
          margin: 0;
        }
        h1 { 
          font-size: 3.5rem; 
          margin-bottom: 20px;
        }
        p { 
          font-size: 1.6rem; 
          margin: 15px 0;
        }
        .time {
          font-family: monospace;
          background: #333;
          padding: 10px 20px;
          border-radius: 8px;
          display: inline-block;
          margin-top: 20px;
        }
      </style>
    </head>
    <body>
      <h1>✅ Server is Running!!!!!</h1>
      <p>Your server is working perfectly.</p>
      <p class="time">Current time: ${currentTime}</p>
    </body>
    </html>
  `);
});

//global error handle
app.use(globalErrorHandler);

// handle not found route
app.use((req: Request, res: Response) => {
  res.status(StatusCodes.NOT_FOUND).json({
    success: false,
    message: "Not Found",
    errorMessages: [
      {
        path: req.originalUrl,
        message: "API DOESN'T EXIST",
      },
    ],
  });
});

export default app;
