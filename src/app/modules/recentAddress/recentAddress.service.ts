import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { errorLogger } from "../../../shared/logger";
import { RecentAddress } from "./recentAddress.model";

/** Shown per passenger (newest first). */
export const RECENT_ADDRESS_LIMIT = 10;
/** Kept per passenger; older rows are removed. */
export const RECENT_ADDRESS_KEEP = 30;
const ADDRESS_MAX = 300;

/**
 * "123  Main St., Chester , VA" and "123 main st, chester, va" are the same
 * place for the list: lower case, no punctuation spacing, single spaces.
 */
export const normalizeAddress = (address: string) =>
  address
    .toLowerCase()
    .replace(/[.,;#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const isPoint = (value: unknown): value is number[] =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((n) => typeof n === "number" && Number.isFinite(n)) &&
  Math.abs(value[0]) <= 180 &&
  Math.abs(value[1]) <= 90;

export type AddressUse = { address?: unknown; location?: unknown };

/** Clean text + point, or null when it can't be listed. */
export const toAddressUse = (use: AddressUse) => {
  if (typeof use.address !== "string") return null;
  const address = use.address.replace(/\s+/g, " ").trim().slice(0, ADDRESS_MAX);
  const addressKey = normalizeAddress(address);
  if (!addressKey || !isPoint(use.location)) return null;
  return { address, addressKey, location: use.location };
};

/**
 * Remember the addresses of a booking for its passenger. Same address again
 * = one row, moved to the top (count + 1). Never throws: the booking is
 * already saved.
 */
const recordAddresses = async (userId: unknown, uses: AddressUse[], at = new Date()) => {
  try {
    const id = String(userId ?? "");
    if (!Types.ObjectId.isValid(id)) return 0;
    const owner = new Types.ObjectId(id);
    const seen = new Set<string>();
    const ops = [];
    for (const use of uses) {
      const clean = toAddressUse(use);
      if (!clean || seen.has(clean.addressKey)) continue;
      seen.add(clean.addressKey);
      ops.push({
        updateOne: {
          filter: { userId: owner, addressKey: clean.addressKey },
          update: {
            $set: { address: clean.address, location: clean.location, lastUsedAt: at },
            $inc: { useCount: 1 },
          },
          upsert: true,
        },
      });
    }
    if (!ops.length) return 0;
    await RecentAddress.bulkWrite(ops, { ordered: false });

    // Keep the list short: drop everything past the newest KEEP rows.
    const stale = await RecentAddress.find({ userId: owner })
      .sort({ lastUsedAt: -1, _id: -1 })
      .skip(RECENT_ADDRESS_KEEP)
      .select("_id")
      .lean();
    if (stale.length) {
      await RecentAddress.deleteMany({ _id: { $in: stale.map((row) => row._id) } });
    }
    return ops.length;
  } catch (error) {
    errorLogger.error("Saving recent addresses failed", error);
    return 0;
  }
};

/** Newest first, for the passenger's own booking form or staff booking for them. */
const getRecentAddresses = async (userId: string, limit?: unknown) => {
  if (!Types.ObjectId.isValid(userId) || !/^[0-9a-f]{24}$/i.test(userId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid user id");
  }
  const n = Math.floor(Number(limit));
  const size = Number.isFinite(n) && n >= 1 ? Math.min(n, RECENT_ADDRESS_LIMIT) : RECENT_ADDRESS_LIMIT;
  return RecentAddress.find({ userId: new Types.ObjectId(userId) })
    .sort({ lastUsedAt: -1, _id: -1 })
    .limit(size)
    .select("address location lastUsedAt useCount")
    .lean();
};

export const RecentAddressServices = { recordAddresses, getRecentAddresses };
