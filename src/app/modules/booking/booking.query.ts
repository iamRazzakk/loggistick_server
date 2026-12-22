import { Types } from "mongoose";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { User } from "../user";
import { format } from "date-fns";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Valid county ids from `?countyId=` (single, comma list or array). */
export const countyIdsFromQuery = (value: unknown): Types.ObjectId[] => {
  if (value === undefined || value === null || value === "") return [];
  const raw = Array.isArray(value) ? value : String(value).split(",");
  return raw
    .map((id) => String(id).trim())
    .filter((id) => id && id !== "all" && Types.ObjectId.isValid(id))
    .map((id) => new Types.ObjectId(id));
};

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Most riders a name search may expand into. Without a cap, a one-letter term
 * turned into a `userId: { $in: [<every user>] }` filter.
 */
export const NAME_SEARCH_MAX_USERS = 1000;

const findUsersByName = (term: string) => {
  const nameParts = term.split(/\s+/).filter(Boolean).slice(0, 5);
  return User.find({
    $and: nameParts.map((part) => ({
      $or: ["firstName", "middleName", "lastName"].map((field) => ({
        [field]: { $regex: escapeRegex(part.slice(0, 50)), $options: "i" },
      })),
    })),
  })
    .select("_id")
    .limit(NAME_SEARCH_MAX_USERS)
    .lean();
};

const parseDay = (value: unknown): string | undefined => {
  if (!value) return undefined;
  if (value instanceof Date && !isNaN(value.getTime())) {
    return format(value, "yyyy-MM-dd");
  }
  const str = String(value).trim();
  if (!str) return undefined;
  if (DAY.test(str)) return str;
  const isoMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];
  return undefined;
};

const queryDay = (value: unknown, field: string) => {
  if (value === undefined || value === null || value === "") return undefined;
  const day = parseDay(value);
  if (!day) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `${field} must be yyyy-MM-dd`,
    );
  }
  return day;
};

/** A trip in one of these statuses is closed, so it is not waiting for review. */
const REVIEW_CLOSED_STATUSES = ["cancelled", "completed", "no-show", "trip-completed"];

/**
 * Every trip in the Pending Review state (Bookings queue, its header count and
 * the dashboard "action required" counts).
 *
 * The queue used to match only `isApproved: "pending"`. A trip that staff set
 * back to "Pending Review" got `bookingStatus: "pending"` but kept
 * `isApproved: "approved"`, so it was in neither the queue nor Ready to Assign
 * (`confirmed`/`assigned` + approved): invisible, with no approve, decline or
 * cancel control. Now either half of the state puts an open trip here. A
 * declined trip (`isApproved: "rejected"`) never does.
 */
export const pendingReviewFilter = (): Record<string, unknown> => ({
  $and: [
    { isApproved: { $ne: "rejected" } },
    {
      $or: [
        { bookingStatus: "pending" },
        { isApproved: "pending", bookingStatus: { $nin: REVIEW_CLOSED_STATUSES } },
      ],
    },
  ],
});

export const buildPendingBookingFilter = async (searchTerm?: string) => {
  const filter: Record<string, unknown> = pendingReviewFilter();
  const term = String(searchTerm ?? "").trim();
  if (!term) return filter;

  const or: Record<string, unknown>[] = [];

  if (/^[a-f0-9]{6}$/i.test(term)) {
    or.push({
      $expr: {
        $regexMatch: {
          input: { $toString: "$_id" },
          regex: `${term}$`,
          options: "i",
        },
      },
    });
  }

  const matchedUsers = await findUsersByName(term);

  if (matchedUsers.length) {
    or.push({ userId: { $in: matchedUsers.map((user) => user._id) } });
  }

  if (or.length) filter.$or = or;
  else filter._id = { $in: [] };

  return filter;
};

/**
 * Trip number as staff type it: "#LOGISS-8A3A4C", "LOGISS-8A3A4C", "#8A3A4C"
 * or "8A3A4C" all mean the last 6 of the trip id.
 */
export const tripNumberSearchTerm = (term: string) =>
  term.trim().replace(/^#/, "").replace(/^LOGISS-?/i, "").trim();

/** Closed without a ride: kept in Trip History even with no driver. */
const CLOSED_WITHOUT_RIDE = ["cancelled", "no-show"];

export const buildTripHistoryFilter = async (query: Record<string, any>) => {
  const filter: Record<string, unknown> = {
    bookingStatus: { $ne: "pending" },
  };
  // A trip that had a driver, or one that was cancelled / marked no-show.
  // PREVIOUS IMPLEMENTATION: `driverId: { $exists: true, $ne: null }` only, so
  // a trip cancelled before a driver was assigned (e.g. a future trip) was
  // never found in Trip History, not even by its trip number.
  // `?unassign=true` replaces this with `driverId: null` (see the services).
  filter.$and = [
    {
      $or: [
        { driverId: { $exists: true, $ne: null } },
        { bookingStatus: { $in: CLOSED_WITHOUT_RIDE } },
      ],
    },
  ];
  const driverId = String(query.driverId ?? "").trim();
  if (driverId && Types.ObjectId.isValid(driverId)) {
    filter.driverId = new Types.ObjectId(driverId);
  }

  // ?countyId=<id> or ?countyId=<id1>,<id2> — filter trips by county.
  const countyIds = countyIdsFromQuery(query.countyId);
  if (countyIds.length === 1) filter.countyId = countyIds[0];
  else if (countyIds.length > 1) filter.countyId = { $in: countyIds };

  const selectedDateObj =
    typeof query.selectedDate === "object" &&
    query.selectedDate !== null &&
    !Array.isArray(query.selectedDate)
      ? query.selectedDate
      : undefined;

  let rawStart =
    query.startDate ??
    query.from ??
    selectedDateObj?.startDate ??
    selectedDateObj?.from;
  let rawEnd =
    query.endDate ??
    query.to ??
    selectedDateObj?.endDate ??
    selectedDateObj?.to;

  if (!rawStart && !rawEnd && typeof query.selectedDate === "string") {
    const rangeMatch = query.selectedDate.match(
      /^(\d{4}-\d{2}-\d{2}(?:T[^\s]+)?)\s*(?:-|to)\s*(\d{4}-\d{2}-\d{2}(?:T[^\s]+)?)$/i,
    );
    if (rangeMatch) {
      rawStart = rangeMatch[1];
      rawEnd = rangeMatch[2];
    }
  }

  const startDate = queryDay(rawStart, "startDate");
  const endDate = queryDay(rawEnd, "endDate");
  if (startDate && endDate && startDate > endDate) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "startDate must be on or before endDate",
    );
  }
  if (startDate || endDate) {
    filter.serviceDate = {
      ...(startDate ? { $gte: startDate } : {}),
      ...(endDate ? { $lte: endDate } : {}),
    };
  } else {
    const rawDates: unknown[] = [];
    const candidates = [
      query.serviceDate,
      query.selectedDate,
      query.date,
      query.selectedDates,
    ];
    for (const c of candidates) {
      if (c === undefined || c === null || c === "") continue;
      if (Array.isArray(c)) {
        rawDates.push(...c);
      } else if (typeof c === "string") {
        rawDates.push(...c.split(","));
      } else {
        rawDates.push(c);
      }
    }

    const parsedDays = rawDates
      .map(parseDay)
      .filter((d): d is string => Boolean(d));

    if (parsedDays.length === 1) {
      filter.serviceDate = parsedDays[0];
    } else if (parsedDays.length > 1) {
      filter.serviceDate = { $in: Array.from(new Set(parsedDays)) };
    }
  }

  const ids =
    query.ids ?? query.bookingIds ?? query.tripIds ?? query.selectedIds;
  if (ids) {
    const rawIds = Array.isArray(ids) ? ids : String(ids).split(",");
    const validIds = rawIds
      .map((id) => String(id).trim())
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    if (validIds.length > 0) {
      filter._id = { $in: validIds };
    }
  }
  const rawTerm = String(query.searchTerm ?? "").trim();
  if (!rawTerm) return filter;
  const term = tripNumberSearchTerm(rawTerm) || rawTerm;
  const or: Record<string, unknown>[] = [];
  // 2–6 hex chars anywhere in the last 6 of the trip _id
  if (/^[a-f0-9]{2,6}$/i.test(term)) {
    or.push({
      $expr: {
        $regexMatch: {
          input: {
            $substrCP: [
              { $toString: "$_id" },
              {
                $subtract: [{ $strLenCP: { $toString: "$_id" } }, 6],
              },
              6,
            ],
          },
          regex: escapeRegex(term),
          options: "i",
        },
      },
    });
  } else if (/^[a-f0-9]{24}$/i.test(term) && Types.ObjectId.isValid(term)) {
    or.push({ _id: new Types.ObjectId(term) });
  }
  const matchedUsers = await findUsersByName(term);
  if (matchedUsers.length) {
    or.push({ userId: { $in: matchedUsers.map((user) => user._id) } });
  }
  if (or.length) filter.$or = or;
  else filter._id = { $in: [] };
  return filter;
};




export const buildApprovedBookingFilter = async (searchTerm?: string) => {
  const filter: Record<string, unknown> = {
    bookingStatus: { $in: ["confirmed", "assigned"] },
    isApproved: "approved",
  };
  const term = String(searchTerm ?? "").trim();
  if (!term) return filter;

  const or: Record<string, unknown>[] = [];

  // 2–6 hex chars anywhere in the last 6 of _id.
  // "5e", "900", "003", and "5e9003" all hit ...5e9003
  if (/^[a-f0-9]{2,6}$/i.test(term)) {
    or.push({
      $expr: {
        $regexMatch: {
          input: {
            $substrCP: [
              { $toString: "$_id" },
              {
                $subtract: [{ $strLenCP: { $toString: "$_id" } }, 6],
              },
              6,
            ],
          },
          regex: escapeRegex(term),
          options: "i",
        },
      },
    });
  } else if (/^[a-f0-9]{24}$/i.test(term) && Types.ObjectId.isValid(term)) {
    or.push({ _id: new Types.ObjectId(term) });
  }

  const matchedUsers = await findUsersByName(term);

  if (matchedUsers.length) {
    or.push({ userId: { $in: matchedUsers.map((user) => user._id) } });
  }

  if (or.length) filter.$or = or;
  else filter._id = { $in: [] };

  return filter;
};