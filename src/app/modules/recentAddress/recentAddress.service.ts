import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { errorLogger, logger } from "../../../shared/logger";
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

/** Two different addresses closer than this share one point. */
export const SAME_POINT_METRES = 15;
/** The same address text further than this from its saved point has moved. */
export const MOVED_POINT_METRES = 150;

/** Rough metres between two [lng, lat] points (fine at these distances). */
export const metresBetween = (a: number[], b: number[]) => {
  const toRad = Math.PI / 180;
  const x = (b[0] - a[0]) * toRad * Math.cos(((a[1] + b[1]) / 2) * toRad);
  const y = (b[1] - a[1]) * toRad;
  return Math.sqrt(x * x + y * y) * 6371000;
};

/**
 * One place written two ways ("6501 Iron Bridge Rd" and "6501 Iron Bridge
 * Road, North Chesterfield, VA"): same first two words of the normalised text
 * (house number + street). Such rows may share a point.
 */
export const samePlaceText = (keyA: string, keyB: string) => {
  const head = (key: string) => key.split(" ").slice(0, 2).join(" ");
  return keyA === keyB || head(keyA) === head(keyB);
};

/** A different address at (nearly) the same point: one of the two is wrong. */
const sharesPoint = (
  a: { addressKey: string; location: number[] },
  b: { addressKey: string; location: number[] },
) =>
  !samePlaceText(a.addressKey, b.addressKey) &&
  metresBetween(a.location, b.location) < SAME_POINT_METRES;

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
 *
 * QA 12/22 round 3 (R3-1): the text and the point come from the client, and
 * an older form sent a new text with the previous address's point. So:
 * - two different addresses of one booking at the same point are not saved
 *   (one of them has the other's point);
 * - when a saved address comes back with a point somewhere else, the newest
 *   point is kept but the row is marked `pointDisputed` until a later booking
 *   uses the same point again. The list reports it as `locationTrusted: false`.
 */
const recordAddresses = async (userId: unknown, uses: AddressUse[], at = new Date()) => {
  try {
    const id = String(userId ?? "");
    if (!Types.ObjectId.isValid(id)) return 0;
    const owner = new Types.ObjectId(id);
    const seen = new Set<string>();
    const all: NonNullable<ReturnType<typeof toAddressUse>>[] = [];
    for (const use of uses) {
      const clean = toAddressUse(use);
      if (!clean || seen.has(clean.addressKey)) continue;
      seen.add(clean.addressKey);
      all.push(clean);
    }
    const usable = all.filter((use) => !all.some((other) => other !== use && sharesPoint(use, other)));
    if (usable.length < all.length) {
      logger.warn(
        `Recent addresses: different addresses with one point were not saved (passenger ${id})`,
      );
    }
    if (!usable.length) return 0;

    const saved = await RecentAddress.find({
      userId: owner,
      addressKey: { $in: usable.map((use) => use.addressKey) },
    })
      .select("addressKey location")
      .lean();
    const savedPoint = new Map<string, number[]>();
    for (const row of saved) if (isPoint(row.location)) savedPoint.set(row.addressKey, row.location);

    const ops = usable.map((clean) => {
      const before = savedPoint.get(clean.addressKey);
      const moved = Boolean(before) && metresBetween(before!, clean.location) > MOVED_POINT_METRES;
      if (moved) {
        logger.warn(
          `Recent addresses: "${clean.address}" moved from [${before}] to [${clean.location}] (passenger ${id})`,
        );
      }
      return {
        updateOne: {
          filter: { userId: owner, addressKey: clean.addressKey },
          update: {
            $set: {
              address: clean.address,
              location: clean.location,
              lastUsedAt: at,
              pointDisputed: moved,
            },
            $inc: { useCount: 1 },
          },
          upsert: true,
        },
      };
    });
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

/**
 * Newest first, for the passenger's own booking form or staff booking for them.
 *
 * Each row says whether its point can be used as is (`locationTrusted`). It is
 * false when the point is disputed (see recordAddresses), or when the same
 * point is saved for a different address: another row of this passenger (all
 * kept rows, not only the ones returned) or one of `pastUses`, the passenger's
 * earlier trips. One of the two texts has the wrong point and we can't tell
 * which, so the client should look the address up again.
 */
const getRecentAddresses = async (userId: string, limit?: unknown, pastUses: AddressUse[] = []) => {
  if (!Types.ObjectId.isValid(userId) || !/^[0-9a-f]{24}$/i.test(userId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid user id");
  }
  const n = Math.floor(Number(limit));
  const size = Number.isFinite(n) && n >= 1 ? Math.min(n, RECENT_ADDRESS_LIMIT) : RECENT_ADDRESS_LIMIT;
  const rows = await RecentAddress.find({ userId: new Types.ObjectId(userId) })
    .sort({ lastUsedAt: -1, _id: -1 })
    .limit(RECENT_ADDRESS_KEEP)
    .select("address addressKey location lastUsedAt useCount pointDisputed")
    .lean();

  const known = rows.flatMap((row) => toAddressUse(row) ?? []);
  const past = pastUses.flatMap((use) => toAddressUse(use) ?? []);
  return rows.slice(0, size).map(({ addressKey: _key, pointDisputed, ...row }) => {
    const own = toAddressUse(row);
    const locationTrusted =
      Boolean(own) &&
      !pointDisputed &&
      !known.some((other) => sharesPoint(own!, other)) &&
      !past.some((other) => sharesPoint(own!, other));
    return { ...row, locationTrusted };
  });
};

export const RecentAddressServices = { recordAddresses, getRecentAddresses };
