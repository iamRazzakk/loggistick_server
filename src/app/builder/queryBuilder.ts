import { QueryFilter, Query } from "mongoose";

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Never filter, sort or select by these. Sorting/filtering on a secret lets a
// caller binary-search its value even when the field itself is never returned.
const BLOCKED_FIELDS = [
  "password",
  "tokenVersion",
  "fcmToken",
  "fcmTokens",
  "stripeCustomerId",
  "stripeDefaultPaymentMethodId",
  "socialId",
  "otp",
  "oneTimeCode",
  "authentication",
  "resetToken",
  "refreshToken",
  "accessToken",
];
const isBlockedField = (field: string) =>
  BLOCKED_FIELDS.some(
    (blocked) =>
      field === blocked ||
      field.startsWith(`${blocked}.`) ||
      field.endsWith(`.${blocked}`),
  );

/** Largest page size any list returns (the dashboard asks for up to 500). */
export const QUERY_MAX_LIMIT = 500;
/** Skip-based paging past this many rows is refused (each skipped row is read). */
export const QUERY_MAX_SKIP = 100_000;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

/** page/limit from the query string, bounded so skip stays small and safe. */
const resolvePaging = (query: Record<string, unknown> | undefined) => {
  const limit = Math.min(toPositiveInt(query?.limit, 10), QUERY_MAX_LIMIT);
  const maxPage = Math.floor(QUERY_MAX_SKIP / limit) + 1;
  const page = Math.min(toPositiveInt(query?.page, 1), maxPage);
  return { page, limit, skip: (page - 1) * limit };
};

const isPrimitive = (value: unknown) =>
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

/**
 * Query-string values are user input. Only plain values (or arrays of plain
 * values) are allowed — objects such as {"$regex": ...} / {"$ne": ...} and
 * keys starting with "$" are dropped, so no MongoDB operators can be injected.
 */
const sanitizeFilter = (input: Record<string, unknown>) => {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key.startsWith("$") || isBlockedField(key)) continue;
    if (isPrimitive(value)) {
      safe[key] = value;
    } else if (Array.isArray(value) && value.every(isPrimitive)) {
      safe[key] = { $in: value };
    }
  }
  return safe;
};

class QueryBuilder<T> {
  public modelQuery: Query<T[], T>;
  public query: Record<string, unknown>;

  constructor(modelQuery: Query<T[], T>, query: Record<string, unknown>) {
    this.modelQuery = modelQuery;
    this.query = query;
  }

  //searching
  search(searchableFields: string[]) {
    const term = this?.query?.searchTerm;
    if (typeof term === "string" && term.trim()) {
      // Escape so the search text is matched literally (no regex / ReDoS).
      const safeTerm = escapeRegex(term.trim().slice(0, 100));
      this.modelQuery = this.modelQuery.find({
        $or: searchableFields.map(
          (field) =>
            ({
              [field]: {
                $regex: safeTerm,
                $options: "i",
              },
            }) as QueryFilter<T>,
        ),
      });
    }
    return this;
  }

  //filtering
  filter() {
    const queryObj = { ...this.query };
    const excludeFields = ["searchTerm", "sort", "page", "limit", "fields"];
    excludeFields.forEach((el) => delete queryObj[el]);

    // Handle price range specially: ?price[min]=10&price[max]=50
    const priceRaw = queryObj["price"];
    delete queryObj["price"];

    const safeFilter = sanitizeFilter(queryObj);

    if (priceRaw && typeof priceRaw === "object") {
      const priceObj = priceRaw as { min?: unknown; max?: unknown };
      const priceFilter: Record<string, number> = {};
      const min = Number(priceObj.min);
      const max = Number(priceObj.max);
      if (priceObj.min !== undefined && Number.isFinite(min)) {
        priceFilter.$gte = min;
      }
      if (priceObj.max !== undefined && Number.isFinite(max)) {
        priceFilter.$lte = max;
      }
      if (Object.keys(priceFilter).length) safeFilter.price = priceFilter;
    } else if (isPrimitive(priceRaw)) {
      safeFilter.price = priceRaw;
    }

    // Query-string keys may only NARROW the service's base filter, never replace
    // it: Mongoose merges find() conditions key by key, so `?userId=<victim>`
    // would otherwise overwrite `{ userId: req.user.id }` (IDOR).
    const base = (this.modelQuery.getFilter?.() ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(safeFilter)) {
      if (key in base) delete safeFilter[key];
    }

    this.modelQuery = this.modelQuery.find(safeFilter as QueryFilter<T>);
    return this;
  }

  //sorting
  sort() {
    const raw = typeof this?.query?.sort === "string" ? this.query.sort : "";
    const sort =
      raw
        .split(/[\s,]+/)
        .filter((field) => field && !isBlockedField(field.replace(/^-/, "")))
        .join(" ") || "-createdAt";
    this.modelQuery = this.modelQuery.sort(sort);

    return this;
  }

  //pagination
  paginate() {
    const { limit, skip } = resolvePaging(this?.query);

    this.modelQuery = this.modelQuery.skip(skip).limit(limit);

    return this;
  }

  //fields filtering
  fields() {
    // "+field" would force-select hidden fields (e.g. +password) — not allowed.
    const raw = typeof this?.query?.fields === "string" ? this.query.fields : "";
    const fields =
      raw
        .split(",")
        .map((field) => field.trim())
        .filter(
          (field) =>
            field &&
            !field.startsWith("+") &&
            !isBlockedField(field.replace(/^-/, "")),
        )
        .join(" ") || "-__v";
    this.modelQuery = this.modelQuery.select(fields);

    return this;
  }

  //populating
  populate(populateFields: string[], selectFields: Record<string, unknown>) {
    this.modelQuery = this.modelQuery.populate(
      populateFields.map((field) => ({
        path: field,
        select: selectFields[field],
      })),
    );
    return this;
  }

  //pagination information
  async getPaginationInfo() {
    const total = await this.modelQuery.model.countDocuments(
      this.modelQuery.getFilter(),
    );
    const { limit, page } = resolvePaging(this?.query);
    const totalPage = Math.ceil(total / limit);

    return {
      total,
      limit,
      page,
      totalPage,
    };
  }
}

export default QueryBuilder;
