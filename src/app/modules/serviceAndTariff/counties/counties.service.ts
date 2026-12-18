import { StatusCodes } from "http-status-codes";
import { Types } from "mongoose";
import ApiError from "../../../../errors/ApiErrors";
import { redisService } from "../../../../redis/redis.service";
import { Payers } from "../payers/payers.model";
import { countyPointGeoFilter } from "./counties.geofence.utils";
import {
  geofencesFromLegacyPolygon,
  unionGeometryFromGeofences,
} from "./counties.geofence.utils";
import { ICounty } from "./counties.interface";
import { County } from "./counties.model";
import {
  defaultPriceMethodFromRules,
  zonePricingFromPricingRules,
} from "./counties.pricingRules.utils";
import { getPriceFieldsToUnset } from "./counties.sanitizeByPriceMethod.utils";
import { countyMergedRulesSchema } from "./counties.validation";
import {
  assertGeometryFitsDocument,
  simplifyGeofences,
} from "./counties.simplify.utils";
import { notify } from "../../notify";
import { User } from "../../user";
import { errorLogger } from "../../../../shared/logger";

/** Readable names of policy fields for the QA-14 N-103 notice. */
const POLICY_FIELD_LABELS: Record<string, string> = {
  geofences: "service area",
  coversAreasGeoJSON: "service area",
  priceMethod: "price method",
  pricingRules: "pricing rules",
  zonePricing: "zone pricing",
  programRules: "program rules",
  eligibility: "eligibility",
  isActive: "active",
};

/** Top-level fields whose stored value changed (JSON compare). */
export const changedCountyFields = (
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: string[],
) => {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const labels = keys
    .filter((key) => !["updatedAt", "createdAt", "__v", "_id"].includes(key))
    .filter((key) => !same(before[key], after[key]))
    .map((key) => POLICY_FIELD_LABELS[key] ?? key);
  return [...new Set(labels)];
};

/**
 * QA-14 N-103: admins hear that a Funding Source policy changed (which
 * fields, by whom). Never throws; nothing is sent when nothing changed.
 */
const notifyPolicyChanged = async (
  county: { _id: unknown; name?: string },
  changes: string[],
  actor?: { id?: unknown; [key: string]: unknown },
) => {
  if (!changes.length) return;
  try {
    const who = actor?.id
      ? await User.findById(String(actor.id)).select("firstName lastName email").lean<{
          firstName?: string;
          lastName?: string;
          email?: string;
        }>()
      : null;
    void notify("funding_source.policy_changed", {
      countyId: county._id,
      entityType: "funding_source",
      entityId: county._id,
      actorId: actor?.id,
      vars: {
        name: [who?.firstName, who?.lastName].filter(Boolean).join(" ").trim() || who?.email || "Staff",
        fundingSource: county.name ?? "",
        changes: changes.join(", "),
      },
      dedupeKey: `funding_source.policy_changed:${String(county._id)}:${Date.now()}`,
    });
  } catch (error) {
    errorLogger.error(`Policy change notice failed for ${String(county._id)}`, error);
  }
};

const prepareCountyPayload = (payload: Partial<ICounty>): Partial<ICounty> => {
  const next = { ...payload };

  if ((!next.geofences || !next.geofences.length) && next.coversAreasGeoJSON) {
    next.geofences = geofencesFromLegacyPolygon(next.coversAreasGeoJSON);
  }
  if (next.geofences?.length) {
    // Large boundary files would not fit in one document; see simplify utils.
    next.geofences = simplifyGeofences(next.geofences);
    next.coversAreasGeoJSON = unionGeometryFromGeofences(next.geofences);
    assertGeometryFitsDocument(next);
  }
  if (next.pricingRules?.length) {
    next.zonePricing = zonePricingFromPricingRules(
      next.pricingRules,
      next.zonePricing,
    );
    if (!next.priceMethod) {
      next.priceMethod = defaultPriceMethodFromRules(next.pricingRules);
    }
  }
  return next;
};

/**
 * Drop every cached county response for this county and its payer(s).
 * List keys are versioned (`:v2`, `:v3`), so all versions are cleared — a missed
 * version keeps serving a stale list for 24h.
 */
const LIST_CACHE_VERSIONS = ["", ":v2", ":v3"];

const clearCountyCaches = async (
  countyId: string,
  payerIds: Array<unknown>,
) => {
  const keys = new Set<string>([
    "counties",
    `county:${countyId}`,
    `counties:${countyId}`,
  ]);
  for (const v of LIST_CACHE_VERSIONS) keys.add(`counties:list${v}`);
  for (const raw of payerIds) {
    if (!raw) continue;
    const payerId = String(raw);
    keys.add(`counties:${payerId}`);
    for (const v of LIST_CACHE_VERSIONS)
      keys.add(`counties:payer:${payerId}${v}`);
  }
  await Promise.all([...keys].map((key) => redisService.del(key)));
};

// MongoDB rejects polygons it cannot index (self-crossing edges, too few
// points). Turn that into a message the admin can act on.
const withGeofenceErrors = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    const err = error as { code?: number; message?: string };
    if (
      err?.code === 16755 ||
      /geo keys|Loop is not valid|Edges \d+ and \d+ cross/i.test(
        err?.message ?? "",
      )
    ) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        "One of the geofence boundaries is not a valid polygon (its edges cross or a ring is not closed). Fix the GeoJSON file and upload it again.",
      );
    }
    if (
      /BSONObj size|object to insert too large|document is larger/i.test(
        err?.message ?? "",
      )
    ) {
      throw new ApiError(
        StatusCodes.REQUEST_TOO_LONG,
        "The geofence boundaries are too large to save. Upload fewer files at once or use lower-detail boundary files.",
      );
    }
    throw error;
  }
};

const createCountiesIntoDB = async (payload: ICounty) => {
  const payer = await Payers.findById(payload.payersId).lean();
  if (!payer) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Payer not found");
  }

  const prepared = prepareCountyPayload(payload) as ICounty;

  const result = await withGeofenceErrors(() => County.create(prepared));
  if (!result) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Failed to create county");
  }

  await clearCountyCaches(result._id.toString(), [result.payersId]);

  await redisService.post({
    key: `county:${result._id.toString()}`,
    value: JSON.stringify(result.toObject()),
    expiration: 24 * 60 * 60,
  });

  return result;
};

/** Strict 24-hex check: Types.ObjectId.isValid() also accepts any 12-char string. */
const isObjectIdString = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{24}$/i.test(id);

const assertCountyId = (id: unknown) => {
  if (!isObjectIdString(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Valid county id is required");
  }
};

/** Staff see the whole contract; riders/drivers never need boundary geometry. */
const STAFF_ROLES = new Set(["SUPER_ADMIN", "DISPATCHER"]);
const NO_GEOMETRY = "-geofences.geometry -coversAreasGeoJSON";

/**
 * `?fields=name,isActive` — inclusion-only projection for pickers.
 * County docs carry full geofence geometry, so callers that only need a
 * label must not pull the whole contract.
 */
const parseCountyFields = (fields?: string) =>
  String(fields || "")
    .split(",")
    .map((field) => field.trim())
    .filter((field) => /^[A-Za-z_][\w.]*$/.test(field))
    .slice(0, 30);

/**
 * GET /counties is public (signup needs it). `?fields=` there may only pick
 * label / program fields — never multi-MB geometry or the rate cards.
 */
const PUBLIC_COUNTY_FIELDS = new Set([
  "_id",
  "name",
  "isActive",
  "payersId",
  "fundingSourceId",
  "programName",
  "organizationType",
  "description",
  "priceMethod",
  "programRules",
  "eligibility",
  "effectiveFrom",
  "effectiveTo",
  "geofences.name",
]);
const isPublicCountyField = (field: string) =>
  PUBLIC_COUNTY_FIELDS.has(field) ||
  field.startsWith("programRules.") ||
  field.startsWith("eligibility.");

/** Most ids accepted in one `?countyId=` list. */
const MAX_COUNTY_IDS = 100;

/** `?countyId=<id>` or `<id1>,<id2>` → valid ObjectIds (invalid ids are dropped). */
const countyIdFilter = (countyId?: string) => [
  ...new Set(
    String(countyId || "")
      .split(",")
      .map((id) => id.trim())
      .filter(isObjectIdString),
  ),
]
  .slice(0, MAX_COUNTY_IDS)
  .map((id) => new Types.ObjectId(id));

const getAllCountiesFromDB = async (countyId?: string, fields?: string) => {
  const filter: Record<string, unknown> = { isActive: true };
  const ids = countyIdFilter(countyId);
  if (countyId && !ids.length) return [];
  if (ids.length) filter._id = { $in: ids };

  const selected = parseCountyFields(fields).filter(isPublicCountyField);
  if (selected.length) {
    return County.find(filter).select(selected.join(" ")).lean();
  }

  // v3: list cards only need names + fence count — never full geofence geometry.
  // Only the full list is cached; a county-filtered list is read live.
  const cacheKey = ids.length ? null : "counties:list:v3";
  const cachedCounties = cacheKey ? await redisService.get(cacheKey) : null;
  if (cachedCounties) {
    return JSON.parse(cachedCounties);
  }

  const result = await County.find(filter)
    .select(
      "_id name programName organizationType priceMethod isActive fundingSourceId geofences.name",
    )
    .lean();

  if (cacheKey && result.length) {
    await redisService.post({
      key: cacheKey,
      value: JSON.stringify(result),
      expiration: 24 * 60 * 60,
    });
  }

  return result;
};

/** Admin view of one county (active or not), looked up by county id. */
const getAllCountiesForAdmin = async (id: string, fields?: string) => {
  assertCountyId(id);
  const filter = { _id: new Types.ObjectId(id) };
  const selected = parseCountyFields(fields);
  if (selected.length) {
    return County.find(filter).select(selected.join(" ")).lean();
  }
  return County.find(filter).lean();
};

const getSingleCountyFromDB = async (id: string, role?: string) => {
  assertCountyId(id);
  if (role && !STAFF_ROLES.has(role)) {
    // Riders/drivers: same contract minus boundary geometry (often MBs).
    const county = await County.findById(id).select(NO_GEOMETRY).lean();
    if (!county) {
      throw new ApiError(StatusCodes.NOT_FOUND, "County not found");
    }
    return county;
  }

  const cacheKey = `county:${id}`;
  const cachedCounty = await redisService.get(cacheKey);
  if (cachedCounty) {
    return JSON.parse(cachedCounty);
  }

  const result = await County.findById(id).lean();

  if (!result) {
    throw new ApiError(StatusCodes.NOT_FOUND, "County not found");
  }

  await redisService.post({
    key: cacheKey,
    value: JSON.stringify(result),
    expiration: 24 * 60 * 60,
  });

  return result;
};

/** Fields whose change requires re-running the price/date rules. */
const RULE_KEYS = new Set([
  "priceMethod",
  "flat_rate_price",
  "mileage_based_price",
  "mileage_brackets",
  "initial_miles",
  "initial_charge",
  "additional_per_mile",
  "zonePricing",
  "pricingRules",
  "effectiveFrom",
  "effectiveTo",
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

/**
 * Merge `incoming` onto `stored` for plain nested objects (eligibility, programRules, …)
 * so a partial edit keeps sibling fields. Arrays and primitives replace the stored value.
 */
const mergeNested = (stored: unknown, incoming: unknown): unknown => {
  if (!isPlainObject(stored) || !isPlainObject(incoming)) return incoming;
  const result: Record<string, unknown> = { ...stored };
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    result[key] = mergeNested(stored[key], value);
  }
  return result;
};

const REPLACE_ON_UPDATE = new Set(["zonePricing"]);

/** Only the keys the client sent, with nested objects merged onto the stored county. */
const buildCountyUpdate = (
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
) => {
  const update: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    // zonePricing is rebuilt from pricingRules as a whole; merging would keep a
    // removed zone's old rates (e.g. an outside card after its rule was deleted).
    update[key] = REPLACE_ON_UPDATE.has(key) ? value : mergeNested(existing[key], value);
  }
  return update;
};

const updateCountiesFromDB = async (
  id: string,
  payload: Partial<ICounty>,
  actor?: { id?: unknown; [key: string]: unknown },
) => {
  assertCountyId(id);
  const existing = await County.findById(id).lean();
  if (!existing) {
    throw new ApiError(StatusCodes.NOT_FOUND, "County not found");
  }

  if (payload.payersId) {
    const payer = await Payers.findById(payload.payersId).lean();
    if (!payer) {
      throw new ApiError(StatusCodes.BAD_REQUEST, "Payer not found");
    }
  }

  const stored = existing as unknown as Record<string, unknown>;
  const update = buildCountyUpdate(
    stored,
    prepareCountyPayload(payload) as Record<string, unknown>,
  );

  if (!Object.keys(update).length) {
    return County.findById(id);
  }

  // Switching price method clears the other method's fields.
  const unset = update.priceMethod
    ? getPriceFieldsToUnset(update.priceMethod as ICounty["priceMethod"])
    : {};
  for (const key of Object.keys(update)) delete unset[key];

  // Only re-check price/date rules when this edit touches them, so an old
  // stored value never blocks editing an unrelated field.
  if (Object.keys(update).some((key) => RULE_KEYS.has(key))) {
    const merged: Record<string, unknown> = { ...stored, ...update };
    for (const key of Object.keys(unset)) delete merged[key];
    const check = countyMergedRulesSchema.safeParse(merged);
    if (!check.success) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        check.error.issues.map((issue) => issue.message).join(". "),
      );
    }
  }

  const result = await withGeofenceErrors(() =>
    County.findByIdAndUpdate(
      id,
      Object.keys(unset).length ? { ...update, $unset: unset } : update,
      { returnDocument: "after", runValidators: true },
    ),
  );

  if (!result) {
    throw new ApiError(StatusCodes.NOT_FOUND, "County not found");
  }

  await clearCountyCaches(id, [existing?.payersId, result.payersId]);

  const after = (typeof result.toObject === "function" ? result.toObject() : result) as unknown as Record<string, unknown>;
  await notifyPolicyChanged(
    result,
    changedCountyFields(stored, after, [...Object.keys(update), ...Object.keys(unset)]),
    actor,
  );

  return result;
};

const deleteCountiesFromDB = async (id: string) => {
  assertCountyId(id);
  const existing = await County.findById(id).select("payersId").lean();

  const result = await County.findByIdAndUpdate(
    id,
    { isActive: false },
    { returnDocument: "after" },
  );

  if (!result) {
    throw new ApiError(StatusCodes.NOT_FOUND, "County not found");
  }

  await clearCountyCaches(id, [existing?.payersId]);

  return result;
};

/**
 * Turns off every county contract of a removed funding source (linked by
 * `fundingSourceId`, plus its `defaultCountyId`) and drops their cached
 * responses, so the contract disappears from lists, signup and pricing.
 * Safe to run again: already-inactive counties only get their caches cleared.
 */
export const deactivateCountiesOfFundingSource = async (
  fundingSourceId: Types.ObjectId,
  defaultCountyId?: Types.ObjectId | null,
) => {
  const linkedCounties = await County.find({
    $or: [
      { fundingSourceId },
      ...(defaultCountyId ? [{ _id: defaultCountyId }] : []),
    ],
  })
    .select("_id payersId")
    .lean();
  if (!linkedCounties.length) return 0;

  await County.updateMany(
    { _id: { $in: linkedCounties.map((county) => county._id) } },
    { $set: { isActive: false } },
  );
  await Promise.all(
    linkedCounties.map((county) =>
      clearCountyCaches(String(county._id), [county.payersId]),
    ),
  );
  return linkedCounties.length;
};

const findCountyByLocationFromDB = async (lng: number, lat: number) => {
  if (
    !Number.isFinite(lng) ||
    !Number.isFinite(lat) ||
    Math.abs(lng) > 180 ||
    Math.abs(lat) > 90
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Invalid longitude or latitude coordinates",
    );
  }

  // The app reads name / programRules from the match; shipping every fence's
  // geometry made each call O(boundary size) — often several MB.
  const result = await County.find({
    isActive: true,
    ...countyPointGeoFilter([lng, lat]),
  })
    .select(NO_GEOMETRY)
    .lean();

  return result;
};

const updateCountiesAdminFromDB = async (
  id: string,
  payload: Partial<ICounty>,
  actor?: { id?: unknown; [key: string]: unknown },
) => {
  const existing = await County.findById(id).lean();

  const prepared = prepareCountyPayload(payload);
  const result = await withGeofenceErrors(() =>
    County.findByIdAndUpdate(id, prepared, {
      returnDocument: "after",
      runValidators: true,
    }),
  );

  if (!result) {
    throw new ApiError(StatusCodes.NOT_FOUND, "County not found");
  }

  await clearCountyCaches(id, [existing?.payersId, result.payersId]);

  if (existing) {
    const after = (typeof result.toObject === "function" ? result.toObject() : result) as unknown as Record<string, unknown>;
    await notifyPolicyChanged(
      result,
      changedCountyFields(existing as unknown as Record<string, unknown>, after, Object.keys(prepared ?? {})),
      actor,
    );
  }

  return result;
};

export const CountiesService = {
  createCountiesIntoDB,
  getAllCountiesFromDB,
  getSingleCountyFromDB,
  updateCountiesFromDB,
  deleteCountiesFromDB,
  findCountyByLocationFromDB,
  getAllCountiesForAdmin,
  updateCountiesAdminFromDB,
};
