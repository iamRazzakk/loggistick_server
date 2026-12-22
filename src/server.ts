import mongoose from "mongoose";
import app from "./app";
import config from "./config";
import { corsOrigins } from "./config/corsOrigins";
import { errorLogger, logger } from "./shared/logger";
import colors from "colors";
import { socketHelper } from "./helpers/socketHelper";
import { Server } from "socket.io";
import seedSuperAdmin from "./DB";
import backfillAdminStatus from "./DB/backfillAdminStatus";
import "./worker/email.worker"; // Email worker
import "./worker/booking.worker"; // Booking worker
import "./worker/notification.worker"; // Broadcast notification worker
import "./worker/pushNotification.worker"; // Push notification worker
import "./worker/export.worker"; // File export worker
import "./worker/driverduty.worker"; // Driver duty worker
import "./worker/drivertracking.worker"; // Driver GPS tracking flush (every 5 min)
import "./worker/driverDocuments.worker"; // Driver document expiry reminders (daily)
import "./worker/report.worker"; // Report assigned worker
import "./worker/notify.worker"; // QA-14 scheduled notices + SMS
// redis client
import "./config/redis.config";
import redisClient, { RedisClient } from "./config/redis.config";
import ApiError from "./errors/ApiErrors";
import { StatusCodes } from "http-status-codes";
import { createServer } from "http";
import {
  attachRedisAdapter,
  SocketAdapterHandle,
} from "./helpers/socketAdapter";

//uncaught exception
process.on("uncaughtException", (error) => {
  errorLogger.error("uncaughtException Detected", error);
  process.exit(1);
});

let server: any;
let socketAdapter: SocketAdapterHandle | undefined;

async function main() {
  try {
    const redisConnected = await RedisClient.connect();
    if (!redisConnected) {
      throw new ApiError(
        StatusCodes.INTERNAL_SERVER_ERROR,
        "Redis connection failed",
      );
    }

    await mongoose.connect(config.database_url as string);
    logger.info(colors.green("🚀 Database connected successfully"));

    await seedSuperAdmin();
    await backfillAdminStatus();

    const port =
      typeof config.port === "number" ? config.port : Number(config.port);

    // Socket.IO (with its Redis adapter and auth) is fully set up before the
    // port opens, so no socket can connect before the auth middleware runs.
    server = createServer(app);

    //socket
    const io = new Server(server, {
      pingTimeout: 60000,
      // Same allow-list as the HTTP API (CORS_ORIGINS). Falls back to "*"
      // when unset. Mobile apps send no browser Origin, so they are unaffected.
      cors: corsOrigins.length
        ? { origin: corsOrigins, credentials: true }
        : { origin: "*" },
    });

    // Shares rooms across API instances; falls back to in-memory (one
    // instance) with a warning when Redis is not configured or not reachable.
    socketAdapter = await attachRedisAdapter(io, redisClient);

    socketHelper.socket(io);
    //@ts-ignore
    global.io = io;

    server.listen(port, config.ip_address as string, () => {
      logger.info(
        colors.yellow(`♻️  Application listening on port:${config.port}`),
      );
    });
  } catch (error: any) {
    console.log(error.message);
    errorLogger.error(colors.red("🤢 Application startup failed"), {
      message: error?.message || error,
      stack: error?.stack,
    });
    process.exit(1);
  }

  //handle unhandledRejection
  process.on("unhandledRejection", (error) => {
    if (server) {
      server.close(() => {
        errorLogger.error("UnhandledRejection Detected", error);
        process.exit(1);
      });
    } else {
      process.exit(1);
    }
  });
}

main();

//SIGTERM
process.on("SIGTERM", async () => {
  logger.info("SIGTERM IS RECEIVE");
  if (server) {
    server.close();
  }
  await socketAdapter?.close();
  await RedisClient.disconnect();
});
