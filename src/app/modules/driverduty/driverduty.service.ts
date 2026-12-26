import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import QueryBuilder from "../../builder/queryBuilder";
import { User } from "../user";
import {
  isDriverOnDuty,
  listDirtyDrivers,
  peekDutyState,
  presentDutyDay,
  stateIsOnDuty,
} from "./driverduty.cache";
import { DRIVER_POPULATE_FIELDS } from "./driverduty.constants";
import { IDriverDuty, IDutyStateCache } from "./driverduty.interface";
import { DriverDuty } from "./driverduty.model";
import { applyDutyToggleInCache } from "./driverduty.processor";
import { flushPendingDuty, ON_DUTY_ROWS } from "./driverduty.onDuty";
import { normalizeDutyDate, presentDriverDuty } from "./driverduty.utils";
import { notifyStaff } from "../../../helpers/notificationsHelper";
import { notify } from "../notify";
import { businessToday } from "../../../util/businessTime";
import { errorLogger } from "../../../shared/logger";

/** Today's trips a driver still has (assigned or under way). */
const OUTSTANDING_TRIP_STATUSES = ["assigned", "confirmed", "in-progress", "trip-started"] as const;

/**
 * QA-14 N-40: a driver went off duty with trips still assigned today. The
 * driver and dispatch are told (urgent). Never throws.
 */
const notifyOfflineWithTrips = async (driverId: string, driverName: string, at: number) => {
  try {
    // Loaded on use: the booking module imports driver duty.
    const { Booking } = await import("../booking");
    const count = await Booking.countDocuments({
      driverId: new Types.ObjectId(driverId),
      serviceDate: businessToday(at),
      bookingStatus: { $in: OUTSTANDING_TRIP_STATUSES },
    });
    if (!count) return;
    void notify("driver.offline_with_trips", {
      driverId,
      entityType: "driver",
      entityId: driverId,
      vars: { count, driverName },
      dedupeKey: `driver.offline_with_trips:${driverId}:${at}`,
    });
  } catch (error) {
    errorLogger.error(`Offline-with-trips check failed for ${driverId}`, error);
  }
};

const MAX_PAGE_SIZE = 200;
const MAX_PAGE = 1000;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

/** Bounded page/limit so a request can't ask for millions of rows or a huge skip. */
const withSafePaging = (query: Record<string, unknown>) => ({
  ...query,
  page: Math.min(toPositiveInt(query.page, 1), MAX_PAGE),
  limit: Math.min(toPositiveInt(query.limit, 10), MAX_PAGE_SIZE),
});

const syncDirtyDutyToDB = flushPendingDuty;

const applyDutyDateFilter = (
  filter: Record<string, unknown>,
  query: { date?: unknown; from?: unknown; to?: unknown },
) => {
  const date = normalizeDutyDate(query.date);
  const from = normalizeDutyDate(query.from);
  const to = normalizeDutyDate(query.to);

  if (date) {
    filter.date = date;
    return;
  }

  if (from || to) {
    filter.date = {
      ...(from ? { $gte: from } : {}),
      ...(to ? { $lte: to } : {}),
    };
  }
};

/**
 * QA 25 Dec 2026: a session left open on Dec 19 was missing on Dec 25, because
 * logs are stored under the day the session began. Adds the earlier logs whose
 * session is still open or ended inside the asked range.
 */
export const withOverlappingSessions = (filter: Record<string, unknown>) => {
  const range = filter.date as { $gte?: string } | undefined;
  if (!range || typeof range !== "object" || !range.$gte) return filter;
  const { date, ...rest } = filter;
  return {
    ...rest,
    $or: [
      { date },
      {
        date: { $lt: range.$gte },
        sessions: {
          $elemMatch: {
            $or: [{ endTime: null }, { endTime: { $gte: new Date(`${range.$gte}T00:00:00Z`) } }],
          },
        },
      },
    ],
  };
};

const reachesInto = (
  day: { sessions?: { endTime?: Date | string | null }[] },
  filter: Record<string, unknown>,
) => {
  const from = (filter.date as { $gte?: string } | undefined)?.$gte;
  if (!from) return false;
  const start = Date.parse(`${from}T00:00:00Z`);
  return (day.sessions ?? []).some((s) => !s.endTime || new Date(s.endTime).getTime() >= start);
};

const dateInFilter = (date: string, filter: Record<string, unknown>) => {
  const value = filter.date;
  if (!value) return true;
  if (typeof value === "string") return value === date;
  if (typeof value === "object" && value) {
    const range = value as { $gte?: string; $lte?: string };
    if (range.$gte && date < range.$gte) return false;
    if (range.$lte && date > range.$lte) return false;
  }
  return true;
};

const driverRefId = (driverId: unknown) => {
  if (!driverId) return "";
  if (typeof driverId === "object" && driverId && "_id" in driverId) {
    return String((driverId as { _id: unknown })._id);
  }
  return String(driverId);
};

const overlayCachedDays = (
  data: Array<IDriverDuty & { driverId?: unknown }>,
  states: Map<string, IDutyStateCache>,
  filter: Record<string, unknown>,
) => {
  if (!states.size) {
    return data.map((duty) => presentDriverDuty(duty));
  }

  const presented = data.map((duty) => {
    const id = driverRefId(duty.driverId);
    const cached = states.get(id)?.days[duty.date];
    if (cached) {
      return {
        ...presentDutyDay(id, cached),
        driverId: duty.driverId,
      };
    }
    return presentDriverDuty(duty);
  });

  // Set lookup: O(page + cached days) instead of scanning the page per day.
  const seen = new Set(
    presented.map((item) => `${driverRefId(item.driverId)}|${item.date}`),
  );
  for (const [id, state] of states) {
    for (const day of Object.values(state.days)) {
      const before = (filter.date as { $gte?: string } | undefined)?.$gte;
      const earlier = Boolean(before && day.date < before && reachesInto(day, filter));
      if (!dateInFilter(day.date, filter) && !earlier) continue;
      const key = `${id}|${day.date}`;
      if (seen.has(key)) continue;
      seen.add(key);
      presented.push(presentDutyDay(id, day));
    }
  }

  return presented.sort((a, b) => (a.date < b.date ? 1 : -1));
};

const needsDriverProfile = (driverId: unknown) => {
  if (!driverId) return false;
  if (typeof driverId === "string") return true;
  return typeof driverId === "object" && !("firstName" in driverId);
};

const attachDriverProfiles = async (
  logs: ReturnType<typeof overlayCachedDays>,
) => {
  const missingIds = [
    ...new Set(
      logs
        .filter((log) => needsDriverProfile(log.driverId))
        .map((log) => driverRefId(log.driverId))
        .filter((id) => Types.ObjectId.isValid(id)),
    ),
  ];

  if (!missingIds.length) return logs;

  const drivers = await User.find({ _id: { $in: missingIds } })
    .select(DRIVER_POPULATE_FIELDS)
    .lean();
  const byId = new Map(drivers.map((driver) => [String(driver._id), driver]));

  return logs.map((log) => {
    const id = driverRefId(log.driverId);
    const profile = byId.get(id);
    return profile ? { ...log, driverId: profile } : log;
  });
};

const loadStates = async (driverIds: string[]) => {
  const unique = [...new Set(driverIds.filter(Boolean))];
  const states = new Map<string, IDutyStateCache>();
  await Promise.all(
    unique.map(async (id) => {
      const state = await peekDutyState(id);
      if (state) states.set(id, state);
    }),
  );
  return states;
};

const parseDriverId = (driverId: unknown) => {
  const value = String(driverId ?? "").trim();
  if (!value) return undefined;
  if (!Types.ObjectId.isValid(value)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid driverId");
  }
  return value;
};

const toggleDutyIntoDB = async (user: JwtPayload) => {
  const driverId = String(user.id);
  // Going ON duty puts the driver in the dispatch pool: only approved,
  // verified, non-banned drivers. Going OFF is always allowed.
  if (!(await isDriverOnDuty(driverId))) {
    const driver = await User.findById(driverId)
      .select("applicationStatus isAdminVerifiedDriver isBanned")
      .lean();
    if (
      !driver ||
      driver.applicationStatus !== "approved" ||
      !driver.isAdminVerifiedDriver ||
      driver.isBanned
    ) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "Your driver account is not approved yet",
      );
    }
    // QA-13: only when the document policy says an expired required
    // document keeps the driver off duty.
    const { expiredDocumentDutyBlock } = await import("../driverDocuments");
    const expired = await expiredDocumentDutyBlock(driverId);
    if (expired) throw new ApiError(StatusCodes.FORBIDDEN, expired);
  }
  const result = await applyDutyToggleInCache(driverId);
  // Dispatch sees who is available. Never fails the toggle (notifyStaff
  // swallows its own errors).
  let profile: { firstName?: string; lastName?: string } | null = null;
  try {
    profile = await User.findById(driverId)
      .select("firstName lastName")
      .lean<{ firstName?: string; lastName?: string } | null>();
  } catch {
    // The name is only for the notice text.
  }
  const name =
    [profile?.firstName, profile?.lastName].filter(Boolean).join(" ").trim() ||
    "A driver";
  const now = Date.now();
  await notifyStaff({
    event: "driver.status",
    text: `${name} is ${result?.action === "on" ? "on duty" : "off duty"}`,
    description:
      result?.action === "on"
        ? "The driver started a duty session and can take trips."
        : "The driver ended their duty session.",
    entityType: "driver",
    entityId: driverId,
    sender: driverId,
    dedupeKey: `driver.status:${driverId}:${result?.action}:${now}`,
    data: { action: result?.action },
  });
  if (result?.action === "off") await notifyOfflineWithTrips(driverId, name, now);
  return result;
};

const getCurrentDutyFromDB = async (user: JwtPayload) => {
  const driverId = String(user.id);
  const cached = await peekDutyState(driverId);
  if (cached) {
    return { isOnDuty: stateIsOnDuty(cached) };
  }

  const isOnDuty = await DriverDuty.exists({
    driverId: new Types.ObjectId(driverId),
    sessions: { $elemMatch: { endTime: null } },
  });

  return { isOnDuty: Boolean(isOnDuty) };
};

const getMyDutyHistoryFromDB = async (
  user: JwtPayload,
  query: Record<string, unknown>,
) => {
  const driverId = new Types.ObjectId(user.id);
  const { date, from, to, driverId: _ignored, ...restQuery } = query;
  const filter: Record<string, unknown> = { driverId };
  applyDutyDateFilter(filter, { date, from, to });

  await syncDirtyDutyToDB([String(user.id)]);

  const qb = new QueryBuilder(
    DriverDuty.find(filter),
    withSafePaging({ sort: "-date", ...restQuery }),
  )
    .filter()
    .sort()
    .paginate();

  const [data, meta, states] = await Promise.all([
    qb.modelQuery.lean<IDriverDuty[]>().exec(),
    qb.getPaginationInfo(),
    loadStates([String(user.id)]),
  ]);

  return {
    data: overlayCachedDays(data, states, filter),
    meta,
  };
};

const getDutyLogsFromDB = async (query: Record<string, unknown>) => {
  const { date, from, to, driverId, ...restQuery } = query;
  const parsedDriverId = parseDriverId(driverId);
  const filter: Record<string, unknown> = {};

  if (parsedDriverId) {
    filter.driverId = new Types.ObjectId(parsedDriverId);
  }
  applyDutyDateFilter(filter, { date, from, to });

  await syncDirtyDutyToDB(parsedDriverId ? [parsedDriverId] : undefined);

  const qb = new QueryBuilder(
    DriverDuty.find(withOverlappingSessions(filter)),
    withSafePaging({ sort: "-date", ...restQuery }),
  )
    .filter()
    .sort()
    .paginate()
    .populate(["driverId"], { driverId: DRIVER_POPULATE_FIELDS });

  const [data, meta] = await Promise.all([
    qb.modelQuery.lean<IDriverDuty[]>().exec(),
    qb.getPaginationInfo(),
  ]);

  const pageDriverIds = data.map((duty) => driverRefId(duty.driverId));
  const extraIds = parsedDriverId ? [parsedDriverId] : await listDirtyDrivers();
  const states = await loadStates([...pageDriverIds, ...extraIds]);
  const logs = overlayCachedDays(data, states, filter);
  const populated = await attachDriverProfiles(logs);

  return {
    data: populated,
    meta,
  };
};

const getAllActiveDriversFromDB = async (query: Record<string, unknown>) => {
  const { isOnDuty: _isOnDuty, ...restQuery } = query;
  // QA 12/22 D: a duty toggle is saved in the cache and on the driver at once
  // (User.isOnDuty, which the Drivers page shows), but reaches DriverDuty only
  // when the delayed flush job runs. Write pending toggles first, as the duty
  // log endpoints do, so Operations counts the same drivers. A cache outage
  // still returns the saved rows. Round 3: the Drivers page reads the same
  // rows (onDutyDriverIds), not the copy on the user.
  await syncDirtyDutyToDB().catch(() => undefined);
  const qb = new QueryBuilder(
    DriverDuty.find({ ...ON_DUTY_ROWS }),
    withSafePaging(restQuery),
  )
    .filter()
    .sort()
    .paginate()
    .populate(["driverId"], { driverId: DRIVER_POPULATE_FIELDS });

  const [data, meta] = await Promise.all([
    qb.modelQuery.lean<IDriverDuty[]>().exec(),
    qb.getPaginationInfo(),
  ]);
  return {
    data,
    meta,
  };
};

export const DriverDutyServices = {
  toggleDutyIntoDB,
  getCurrentDutyFromDB,
  getMyDutyHistoryFromDB,
  getDutyLogsFromDB,
  getAllActiveDriversFromDB,
};
