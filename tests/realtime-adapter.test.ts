// Socket.IO Redis adapter: attached when Redis is configured and answers,
// in-memory fallback (with a warning, no crash) otherwise. No real Redis.
jest.mock("../src/shared/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  errorLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("@socket.io/redis-adapter", () => ({
  createAdapter: jest.fn(() => "redis-adapter-factory"),
}));

import { createAdapter } from "@socket.io/redis-adapter";
import { logger } from "../src/shared/logger";
import {
  attachRedisAdapter,
  isRedisConfigured,
} from "../src/helpers/socketAdapter";

type FakeClient = {
  ping: jest.Mock;
  quit: jest.Mock;
  disconnect: jest.Mock;
  on: jest.Mock;
};

const fakeClient = (ping: () => Promise<unknown>): FakeClient => ({
  ping: jest.fn(ping),
  quit: jest.fn(async () => "OK"),
  disconnect: jest.fn(),
  on: jest.fn(),
});

/** Stand-in for the ioredis base client: duplicate() hands out pub, then sub. */
const fakeBase = (ping: () => Promise<unknown>) => {
  const made: FakeClient[] = [];
  const base = {
    duplicate: jest.fn(() => {
      const client = fakeClient(ping);
      made.push(client);
      return client;
    }),
  };
  return { base: base as any, made };
};

const fakeIo = () => ({ adapter: jest.fn() });

describe("Socket.IO Redis adapter", () => {
  it("attaches the Redis adapter with a pub and a sub client when Redis is configured", async () => {
    const io = fakeIo();
    const { base, made } = fakeBase(async () => "PONG");

    const handle = await attachRedisAdapter(io as any, base, { isConfigured: true });

    expect(handle.enabled).toBe(true);
    expect(base.duplicate).toHaveBeenCalledTimes(2);
    const [pub, sub] = made;
    expect(createAdapter).toHaveBeenCalledWith(pub, sub);
    expect(io.adapter).toHaveBeenCalledWith("redis-adapter-factory");

    await handle.close();
    expect(pub.quit).toHaveBeenCalled();
    expect(sub.quit).toHaveBeenCalled();
  });

  it("keeps the in-memory adapter when Redis is not configured", async () => {
    const io = fakeIo();
    const { base } = fakeBase(async () => "PONG");

    const handle = await attachRedisAdapter(io as any, base, { isConfigured: false });

    expect(handle.enabled).toBe(false);
    expect(base.duplicate).not.toHaveBeenCalled();
    expect(io.adapter).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/not configured/));
    await expect(handle.close()).resolves.toBeUndefined();
  });

  it("falls back without throwing when Redis does not answer", async () => {
    const io = fakeIo();
    const { base, made } = fakeBase(async () => {
      throw new Error("connect ECONNREFUSED");
    });

    const handle = await attachRedisAdapter(io as any, base, { isConfigured: true });

    expect(handle.enabled).toBe(false);
    expect(io.adapter).not.toHaveBeenCalled();
    expect(createAdapter).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/ECONNREFUSED/));
    made.forEach((client) => expect(client.disconnect).toHaveBeenCalled());
  });

  it("falls back when Redis hangs past the timeout", async () => {
    const io = fakeIo();
    const { base } = fakeBase(() => new Promise(() => undefined));

    const handle = await attachRedisAdapter(io as any, base, {
      isConfigured: true,
      timeoutMs: 10,
    });

    expect(handle.enabled).toBe(false);
    expect(io.adapter).not.toHaveBeenCalled();
  });

  it("treats REDIS_HOST or BULLMQIP as Redis being configured", () => {
    expect(isRedisConfigured({ REDIS_HOST: "redis" } as any)).toBe(true);
    expect(isRedisConfigured({ BULLMQIP: "127.0.0.1" } as any)).toBe(true);
    expect(isRedisConfigured({} as any)).toBe(false);
  });
});
