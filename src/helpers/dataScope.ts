import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import ApiError from "../errors/ApiErrors";
import { USER_ROLES } from "../enums/user";
import { User } from "../app/modules/user";
import { County } from "../app/modules/serviceAndTariff";
import { invalidateStaffRecipients } from "./staffRecipientCache";

/**
 * QA-17 data scope: which Funding Sources' data a dashboard user may see.
 *
 * Stored on the user (`User.dataScope`), not the role: the role says what a
 * user can do, the scope says on whose data. A missing scope, or `all: true`,
 * means every Funding Source (the behaviour before scopes existed), so
 * existing staff keep working after deploy. Super Admin is never scoped.
 *
 * A scope lists organizations (Payers: every Funding Source they pay for) and
 * single Funding Sources (County docs; their coverage is the service area).
 * `includePrivatePay` adds records with no Funding Source.
 */
export interface IDataScopeSetting {
  all?: boolean;
  payerIds?: Types.ObjectId[];
  countyIds?: Types.ObjectId[];
  includePrivatePay?: boolean;
}

/** A resolved, restricted scope. `null` everywhere below means "no restriction". */
export interface DataScope {
  countyIds: Types.ObjectId[];
  includePrivatePay: boolean;
}

const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { at: number; scope: DataScope | null }>();

const toIds = (values: unknown[] | undefined): Types.ObjectId[] =>
  (values ?? [])
    .map(String)
    .filter((v) => Types.ObjectId.isValid(v))
    .map((v) => new Types.ObjectId(v));

const uniqueIds = (ids: Types.ObjectId[]) => {
  const seen = new Set<string>();
  return ids.filter((id) => {
    const key = String(id);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** True when the stored setting restricts nothing. */
export const isUnrestrictedSetting = (setting?: IDataScopeSetting | null) =>
  !setting || setting.all !== false;

/** Turn a stored setting into the Funding Sources it reaches (payer → its Funding Sources). */
export const resolveDataScopeSetting = async (
  setting?: IDataScopeSetting | null,
): Promise<DataScope | null> => {
  if (isUnrestrictedSetting(setting)) return null;
  const payerIds = toIds(setting!.payerIds);
  const viaPayers = payerIds.length
    ? await County.find({ payersId: { $in: payerIds } }).select("_id").lean()
    : [];
  return {
    countyIds: uniqueIds([
      ...toIds(setting!.countyIds),
      ...viaPayers.map((c: { _id: unknown }) => new Types.ObjectId(String(c._id))),
    ]),
    includePrivatePay: Boolean(setting!.includePrivatePay),
  };
};

export const resolveUserDataScope = async (userId: string): Promise<DataScope | null> => {
  const user = await User.findById(userId).select("dataScope").lean();
  return resolveDataScopeSetting((user as { dataScope?: IDataScopeSetting } | null)?.dataScope);
};

/**
 * The data scope of the request's user, or null for no restriction. Only
 * dashboard staff (DISPATCHER) are scoped; Super Admin, riders and drivers
 * are handled by their own rules.
 */
export const getDataScope = async (actor?: JwtPayload | null): Promise<DataScope | null> => {
  if (!actor || actor.role !== USER_ROLES.DISPATCHER || !actor.id) return null;
  const key = String(actor.id);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.scope;
  const scope = await resolveUserDataScope(key);
  cache.set(key, { at: Date.now(), scope });
  return scope;
};

/** Forget one user's scope, or everyone's (a Funding Source changed payer). */
export const invalidateDataScope = (userId?: string): void => {
  if (userId) cache.delete(userId);
  else cache.clear();
  // Staff notice recipients (permissions + scope) are cached too.
  invalidateStaffRecipients();
};

// ---------------------------------------------------------------------------
// Filters. Each returns {} (or passes) when the scope is null.
// ---------------------------------------------------------------------------

/** Values of a Funding Source field that are in scope (null = private pay). */
const allowedValues = (scope: DataScope): (Types.ObjectId | null)[] => [
  ...scope.countyIds,
  ...(scope.includePrivatePay ? [null] : []),
];

/**
 * Mongo filter for documents that point at a Funding Source through `field`
 * (Booking.countyId, User.county, RiderEligibility.countyId, …). `$in: [null]`
 * also matches a missing field, so private pay covers old records too.
 */
export const fundingSourceFilter = (
  scope: DataScope | null,
  field = "countyId",
): Record<string, unknown> => (scope ? { [field]: { $in: allowedValues(scope) } } : {});

/** Filter for Funding Source documents themselves (County `_id`). */
export const fundingSourceIdFilter = (scope: DataScope | null): Record<string, unknown> =>
  scope ? { _id: { $in: scope.countyIds } } : {};

/** True when a record with this Funding Source (or none) is in scope. */
export const isFundingSourceInScope = (scope: DataScope | null, countyId: unknown): boolean => {
  if (!scope) return true;
  const id =
    countyId && typeof countyId === "object" && "_id" in (countyId as object)
      ? (countyId as { _id: unknown })._id
      : countyId;
  if (id === null || id === undefined || id === "") return scope.includePrivatePay;
  return scope.countyIds.some((c) => String(c) === String(id));
};

/**
 * For detail and write routes: a record outside the scope answers 404, the
 * same as a missing one, so its existence isn't revealed.
 */
export const assertRecordInScope = (
  scope: DataScope | null,
  countyId: unknown,
  notFoundMessage = "Not found",
): void => {
  if (!isFundingSourceInScope(scope, countyId)) {
    throw new ApiError(StatusCodes.NOT_FOUND, notFoundMessage);
  }
};

/** For create/edit: choosing a Funding Source outside the scope is refused. */
export const assertFundingSourceAllowed = (scope: DataScope | null, countyId: unknown): void => {
  if (!isFundingSourceInScope(scope, countyId)) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      countyId
        ? "This Funding Source is outside your data scope."
        : "Private pay (no Funding Source) is outside your data scope.",
    );
  }
};

/** True when `inner` reaches nothing that `outer` doesn't (null = everything). */
export const isScopeWithin = (inner: DataScope | null, outer: DataScope | null): boolean => {
  if (!outer) return true;
  if (!inner) return false;
  if (inner.includePrivatePay && !outer.includePrivatePay) return false;
  const allowed = new Set(outer.countyIds.map(String));
  return inner.countyIds.every((c) => allowed.has(String(c)));
};

/** Clean a setting from a request: ids only, no duplicates; `all` unless said otherwise. */
export const normalizeDataScopeSetting = (input?: IDataScopeSetting | null): IDataScopeSetting => {
  if (isUnrestrictedSetting(input)) {
    return { all: true, payerIds: [], countyIds: [], includePrivatePay: false };
  }
  const setting = {
    all: false,
    payerIds: uniqueIds(toIds(input!.payerIds)),
    countyIds: uniqueIds(toIds(input!.countyIds)),
    includePrivatePay: Boolean(input!.includePrivatePay),
  };
  if (!setting.payerIds.length && !setting.countyIds.length && !setting.includePrivatePay) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Choose at least one organization, Funding Source or private pay, or give access to all data.",
    );
  }
  return setting;
};

/**
 * A scoped user can't give anyone more data than they see themselves (no
 * escalation through scopes). Super Admin and unscoped staff may give any scope.
 */
export const assertCanGrantDataScope = async (
  actor: JwtPayload,
  setting: IDataScopeSetting,
): Promise<void> => {
  if (actor?.role === USER_ROLES.SUPER_ADMIN) return;
  const own = await getDataScope(actor);
  if (!own) return;
  const target = await resolveDataScopeSetting(setting);
  if (!isScopeWithin(target, own)) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "You can't give access to data outside your own data scope.",
    );
  }
};

/**
 * Add the scope to a Mongoose query as an `$and` clause. A plain key in the
 * base filter could be replaced by a query-string filter (?countyId=…) through
 * QueryBuilder.filter(); `$and` can't, so the scope always holds.
 */
export const andInScope = <Q extends { and: (conds: Record<string, unknown>[]) => Q }>(
  query: Q,
  scope: DataScope | null,
  field = "countyId",
): Q => (scope ? query.and([fundingSourceFilter(scope, field)]) : query);

/** Same as andInScope for a plain filter object (pushed into its `$and`). */
export const addScopeToFilter = <F extends Record<string, unknown>>(
  filter: F,
  scope: DataScope | null,
  field = "countyId",
): F => {
  if (!scope) return filter;
  const and = Array.isArray(filter.$and) ? (filter.$and as unknown[]) : [];
  (filter as Record<string, unknown>).$and = [...and, fundingSourceFilter(scope, field)];
  return filter;
};

/**
 * Background jobs (exports) get only plain query values: carry a scope as two
 * strings and read it back in the worker. Absent keys = no restriction.
 */
export const scopeToQuery = (scope: DataScope | null): Record<string, string> =>
  scope
    ? {
        scopeCountyIds: scope.countyIds.map(String).join(","),
        scopePrivatePay: scope.includePrivatePay ? "1" : "0",
      }
    : {};

export const scopeFromQuery = (query: Record<string, unknown>): DataScope | null => {
  if (typeof query.scopeCountyIds !== "string") return null;
  return {
    countyIds: toIds(query.scopeCountyIds.split(",").filter(Boolean)),
    includePrivatePay: query.scopePrivatePay === "1",
  };
};

/** Query keys only the server sets; drop them from client input. */
export const DATA_SCOPE_QUERY_KEYS = ["scopeCountyIds", "scopePrivatePay"] as const;
