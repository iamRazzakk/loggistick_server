/**
 * Safe query-string handling for staff user lists, and the fields no user
 * response to staff may contain.
 */

/** Credentials / third-party ids. Never sent to the dashboard. */
export const USER_HIDDEN_FIELD_NAMES = [
  "password",
  "tokenVersion",
  "fcmToken",
  "stripeCustomerId",
  "stripeDefaultPaymentMethodId",
  "socialId",
  "accessScope",
] as const;

/** Mongoose exclusion projection for USER_HIDDEN_FIELD_NAMES. */
export const USER_HIDDEN_FIELDS = USER_HIDDEN_FIELD_NAMES.map((f) => `-${f}`).join(" ");

/** Same, but keeps accessScope (the dispatcher list shows each one's pages). */
export const DISPATCHER_HIDDEN_FIELDS = USER_HIDDEN_FIELD_NAMES.filter(
  (f) => f !== "accessScope",
)
  .map((f) => `-${f}`)
  .join(" ");

export const USER_LIST_MAX_LIMIT = 200;
/** Deepest page served: skip stays ≤ 200k documents. */
export const USER_LIST_MAX_PAGE = 1000;

/** Columns staff may sort a user list by. */
export const USER_SORT_FIELDS = [
  "createdAt",
  "updatedAt",
  "firstName",
  "lastName",
  "email",
  "trip",
  "isOnDuty",
  "isBanned",
] as const;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

export const listPaging = (query: Record<string, unknown>) => ({
  page: Math.min(toPositiveInt(query.page, 1), USER_LIST_MAX_PAGE),
  limit: Math.min(toPositiveInt(query.limit, 10), USER_LIST_MAX_LIMIT),
});

/** "-trip,firstName" -> "-trip firstName _id"; unknown fields are dropped. */
export const listSort = (value: unknown, allowed: readonly string[] = USER_SORT_FIELDS) => {
  const fields =
    typeof value === "string"
      ? value.split(/[\s,]+/).filter((f) => allowed.includes(f.replace(/^-/, "")))
      : [];
  if (!fields.length) fields.push("-createdAt");
  // Unique tie-breaker so equal values never repeat or vanish across pages.
  return `${fields.join(" ")} _id`;
};

/**
 * Turns req.query into what QueryBuilder may see: bounded page/limit, a
 * whitelisted sort, the search text (`searchTerm`, or `search` as the
 * dashboard sends it) and only the listed filter fields as plain values.
 */
export const safeListQuery = (
  query: Record<string, unknown> | undefined,
  filterFields: readonly string[] = [],
) => {
  const q = query ?? {};
  const term = typeof q.searchTerm === "string" ? q.searchTerm : q.search;
  const safe: Record<string, unknown> = {
    ...listPaging(q),
    sort: listSort(q.sort),
    ...(typeof term === "string" && term.trim() ? { searchTerm: term } : {}),
  };
  for (const field of filterFields) {
    const value = q[field];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      safe[field] = value;
    }
  }
  return safe;
};

/** 24-hex ObjectId. (Types.ObjectId.isValid also accepts any 12-char string.) */
export const isObjectIdString = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);
