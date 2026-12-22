import type { Server } from "socket.io";
import type Redis from "ioredis";
import { createAdapter } from "@socket.io/redis-adapter";
import { logger } from "../shared/logger";

/**
 * Socket.IO Redis adapter: lets several API instances behind a load balancer
 * share rooms. An event sent on one instance (emitToUsers, booking rooms,
 * chat) also reaches sockets connected to the other instances.
 *
 * Uses the same Redis as BullMQ (the base client from config/redis.config,
 * duplicated into a pub and a sub connection).
 *
 * If Redis is not configured or does not answer at startup, this logs a
 * warning and keeps Socket.IO's default in-memory adapter: one instance
 * still works, but live events then only reach sockets on that instance.
 */

export type SocketAdapterHandle = {
  /** true when the Redis adapter is attached. */
  enabled: boolean;
  /** Close the pub / sub Redis connections (graceful shutdown). */
  close: () => Promise<void>;
};

type AdapterOptions = {
  /** Redis is configured for this process (default: REDIS_HOST or BULLMQIP is set). */
  isConfigured?: boolean;
  /** How long to wait for the pub / sub connections to answer PING. */
  timeoutMs?: number;
};

const NO_ADAPTER: SocketAdapterHandle = {
  enabled: false,
  close: async () => undefined,
};

export const isRedisConfigured = (env: NodeJS.ProcessEnv = process.env) =>
  Boolean(env.REDIS_HOST || env.BULLMQIP);

const pingWithTimeout = (client: Redis, timeoutMs: number) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no answer within ${timeoutMs} ms`)),
      timeoutMs,
    );
    client.ping().then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

const closeQuietly = async (client: Redis) => {
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
};

/** Never throws: on any problem it falls back to the in-memory adapter. */
export const attachRedisAdapter = async (
  io: Server,
  baseClient: Redis,
  options: AdapterOptions = {},
): Promise<SocketAdapterHandle> => {
  const isConfigured = options.isConfigured ?? isRedisConfigured();
  const timeoutMs = options.timeoutMs ?? 5000;

  if (!isConfigured) {
    logger.warn(
      "Socket.IO: Redis is not configured (REDIS_HOST / BULLMQIP). Using the in-memory adapter, so live events only reach users on this instance. Do not run more than one instance this way.",
    );
    return NO_ADAPTER;
  }

  let pubClient: Redis | undefined;
  let subClient: Redis | undefined;
  try {
    pubClient = baseClient.duplicate();
    subClient = baseClient.duplicate();
    for (const client of [pubClient, subClient]) {
      client.on("error", (error) =>
        logger.error(`Socket.IO Redis adapter connection error: ${error?.message || error}`),
      );
    }
    await Promise.all([
      pingWithTimeout(pubClient, timeoutMs),
      pingWithTimeout(subClient, timeoutMs),
    ]);

    io.adapter(createAdapter(pubClient, subClient));
    logger.info("Socket.IO: Redis adapter attached (live events reach all instances)");

    const pub = pubClient;
    const sub = subClient;
    return {
      enabled: true,
      close: async () => {
        await Promise.all([closeQuietly(pub), closeQuietly(sub)]);
      },
    };
  } catch (error: any) {
    logger.warn(
      `Socket.IO: Redis adapter not attached (${error?.message || error}). Using the in-memory adapter, so live events only reach users on this instance.`,
    );
    // Not connected: drop at once instead of waiting for QUIT.
    pubClient?.disconnect();
    subClient?.disconnect();
    return NO_ADAPTER;
  }
};
