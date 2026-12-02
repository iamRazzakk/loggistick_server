import redisClient from "../config/redis.config";

interface IParams {
  key: string;
  value: number | string;
  expiration: number;
}

const post = async (params: IParams) => {
  await redisClient.set(params.key, params.value, "EX", params.expiration);
};

const get = async (key: string) => {
  const value = await redisClient.get(key);
  return value;
};

const del = async (key: string) => {
  await redisClient.del(key);
};

const expire = async (key: string, expiration: number) => {
  await redisClient.expire(key, expiration);
};

/**
 * Atomic counter (Redis INCR). The TTL is set when the key is created, so the
 * window starts at the first hit. Safe under parallel requests, unlike get+set.
 */
const incr = async (key: string, expiration: number) => {
  const count = await redisClient.incr(key);
  if (count === 1) await redisClient.expire(key, expiration);
  return count;
};

export const redisService = {
  post,
  get,
  del,
  expire,
  incr,
};
