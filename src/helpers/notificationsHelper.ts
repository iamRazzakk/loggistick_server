import { USER_ROLES } from "../enums/user";
import {
  INotification,
  Notification,
  NotificationEntityType,
  NotificationEvent,
} from "../app/modules/notification";
import { DispatcherFrontendRoute } from "../util/permissionRouteList";
import { User } from "../app/modules/user";
import {
  pushNotificationQueue,
  SEND_PUSH_NOTIFICATION_JOB,
} from "../queue/pushNotification.queue";
import { logger } from "../shared/logger";
import { userRoom } from "./socketRooms";
import { staffRecipients } from "./staffRecipients";
import { Booking } from "../app/modules/booking";

/**
 * QA-17: the Funding Source a booking notice is about, or undefined when the
 * notice is not about a trip (drivers and fleet are shared by all staff).
 */
const noticeFundingSource = async (
  notice: Pick<StaffNotice, "entityType" | "entityId">,
): Promise<{ countyId: unknown } | undefined> => {
  if (notice.entityType !== "booking" && notice.entityType !== "booking_series") return undefined;
  if (!/^[0-9a-f]{24}$/i.test(String(notice.entityId ?? ""))) return undefined;
  const booking = await Booking.findById(notice.entityId)
    .select("countyId")
    .lean<{ countyId?: unknown }>();
  // A trip that cannot be found is told to unrestricted staff only.
  return { countyId: booking ? booking.countyId ?? null : "__missing__" };
};

// export const sendNotifications = async (data: any): Promise<INotification> => {
//   const result = await Notification.create(data);

//   //@ts-ignore
//   const socketIo = global.io;

//   if (socketIo) {
//     socketIo.emit(`get-notification::${data?.receiver}`, result);
//   }

//   return result;
// };

/**
 * Send a socket event only to the given users. Every authenticated socket
 * joins its own `user:<id>` room (see socketHelper), so nobody else gets it.
 * Never throws: a socket problem must not break the request.
 */
export const emitToUsers = (
  userIds: unknown | unknown[],
  event: string,
  payload: unknown,
) => {
  try {
    const socketIo = (global as typeof globalThis & { io?: any }).io;
    if (!socketIo) return;
    const ids = [
      ...new Set(
        (Array.isArray(userIds) ? userIds : [userIds])
          .map((id) => (id == null ? "" : String(id).trim()))
          .filter(Boolean),
      ),
    ];
    if (!ids.length) return;
    socketIo.to(ids.map(userRoom)).emit(event, payload);
  } catch (error) {
    logger.error(`Socket emit "${event}" failed: ${error}`);
  }
};

/** Duplicate key on { receiver, dedupeKey }: already stored, not an error. */
const isDuplicate = (error: unknown) =>
  (error as { code?: number })?.code === 11000;

/**
 * A trip notice (screen "booking" + referenceId) also gets entityType /
 * entityId / link, so every client can open the record.
 */
const prepareNotification = (data: Record<string, any>) => {
  const doc = { ...data };
  if (!doc.entityType && doc.screen === "booking" && doc.referenceId) {
    doc.entityType = "booking";
    doc.entityId = String(doc.referenceId);
  }
  if (!doc.link && doc.entityType && doc.entityId) {
    doc.link = appLink(doc.entityType, String(doc.entityId));
  }
  return doc;
};

/**
 * Store a notification once. With a dedupeKey a second call for the same
 * receiver (retry, double submit) returns null instead of a duplicate row.
 */
export const createNotificationOnce = async (
  data: Record<string, any>,
): Promise<(INotification & { _id: unknown }) | null> => {
  const doc = prepareNotification(data);
  try {
    return (await Notification.create(doc)) as never;
  } catch (error) {
    if (doc.dedupeKey && isDuplicate(error)) return null;
    throw error;
  }
};

type WriteErrorLike = { code?: number; err?: { code?: number } };

/** Every failed write of a bulk insert was a duplicate key (already stored). */
const onlyDuplicates = (error: unknown) => {
  const e = error as { writeErrors?: WriteErrorLike[]; code?: number };
  const errors: WriteErrorLike[] = Array.isArray(e?.writeErrors)
    ? e.writeErrors
    : e?.code === 11000
      ? [e]
      : [];
  return errors.length > 0 && errors.every((w) => (w?.code ?? w?.err?.code) === 11000);
};

export type StoredNotification = INotification & { _id: unknown; createdAt?: Date };

/**
 * Store many notifications in one round trip (`insertMany`, unordered). The
 * unique { receiver, dedupeKey } index drops repeats (a retry, two instances
 * racing): those count as "already sent". Returns only the rows actually
 * inserted, so callers send live events for new rows only. Any other write
 * error is thrown (a queued job retries; repeats are dropped then).
 */
export const createNotificationsOnce = async (
  docs: Record<string, any>[],
): Promise<StoredNotification[]> => {
  if (!docs.length) return [];
  const prepared = docs.map(prepareNotification);
  try {
    return (await Notification.insertMany(prepared, { ordered: false })) as never;
  } catch (error) {
    if (onlyDuplicates(error)) {
      return ((error as { insertedDocs?: unknown[] }).insertedDocs ?? []) as never;
    }
    throw error;
  }
};

// ---------------------------------------------------------------------------
// Staff fan-out off the request path (HLD 2026-12-22 §3G)
// ---------------------------------------------------------------------------

/** Jobs on the notify worker's queue (see src/worker/notify.worker.ts). */
export const STAFF_NOTICE_JOB = "staff-notice";
export const STAFF_FANOUT_JOB = "staff-fanout";

type StaffJobQueue = (name: string, data: unknown) => Promise<unknown>;
let staffJobQueue: StaffJobQueue | null = null;
const ENQUEUE_TIMEOUT_MS = 2_000;

/**
 * Set by the notify worker once its queue connection is ready. Until then
 * (tests, scripts, Redis down at start) staff notices are written inline.
 */
export const setStaffJobQueue = (queue: StaffJobQueue | null) => {
  staffJobQueue = queue;
};

/**
 * Queue a staff fan-out job. False when there is no queue or Redis does not
 * answer in time: the caller then does the work inline. A job that still
 * lands later is harmless: every staff row has a dedupeKey, so the repeat is
 * dropped and sends nothing.
 */
export const enqueueStaffJob = async (name: string, data: unknown): Promise<boolean> => {
  const queue = staffJobQueue;
  if (!queue) return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      queue(name, data),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("queue timeout")), ENQUEUE_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch (error) {
    logger.warn(`Staff notice job "${name}" not queued, sending inline: ${(error as Error)?.message}`);
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/** `actorId` on live staff events: the user who did it, null for system events. */
export const actorIdOf = (id: unknown): string | null => {
  if (id == null || id === "") return null;
  const value = String((id as { _id?: unknown })?._id ?? id).trim();
  return value || null;
};

export const sendNotifications = async (data: any): Promise<INotification> => {
  const result = await createNotificationOnce(data);

  // Was io.emit (every connected user got everyone's notifications).
  // Same event name, now only to the receiver.
  if (result && data?.receiver) {
    emitToUsers(data.receiver, `get-notification::${data.receiver}`, result);
  }

  return result as INotification;
};

/** Route in the rider / driver app (handled by the app's notification tap). */
export const appLink = (entityType: string, entityId: string) =>
  entityType === "driver_application"
    ? "/driver-application"
    : `/${entityType.replace(/_/g, "-")}/${entityId}`;

/** Dashboard path that opens the record. */
export const dashboardLink = (
  entityType: NotificationEntityType,
  entityId: string,
) => {
  const id = encodeURIComponent(entityId);
  switch (entityType) {
    case "booking":
      return `/bookings?bookingId=${id}`;
    case "booking_series":
      return `/bookings?bookingId=${id}`;
    case "driver_application":
      return `/applications?applicationId=${id}`;
    case "driver":
      return `/drivers?driverId=${id}`;
    case "rider":
      return `/riders?riderId=${id}`;
    case "user":
      return `/staff?userId=${id}`;
    case "report":
      return `/reports?reportId=${id}`;
    case "vehicle":
      return `/fleet/${id}`;
    case "funding_source":
      return `/funding-sources?countyId=${id}`;
    default:
      return "/notifications";
  }
};

/**
 * Dashboard page a dispatcher must have (accessScope) to receive an event.
 * Super admins receive every staff event.
 */
export const STAFF_EVENT_ROUTE: Partial<
  Record<NotificationEvent, DispatcherFrontendRoute>
> = {
  "booking.created": "/bookings",
  "booking.cancelled": "/bookings",
  "booking.will_call": "/bookings",
  "driver_application.submitted": "/applications",
  "driver_document.uploaded": "/applications",
  "driver_document.expiring": "/drivers",
  "driver.status": "/drivers",
  "payment.received": "/transactions",
  "payment.failed": "/transactions",
  "operational.alert": "/operations",
};

/** App/dashboard screen stored with a staff notice, by record type. */
const STAFF_SCREEN: Partial<
  Record<NotificationEntityType, INotification["screen"]>
> = {
  booking: "booking",
  booking_series: "booking",
  driver_application: "driver_application",
};

export type StaffNotice = {
  event: NotificationEvent;
  text: string;
  description?: string;
  entityType: NotificationEntityType;
  entityId: string;
  sender?: unknown;
  /**
   * Who did it (sent as `actorId` on the live event, so their own dashboard
   * shows no toast; they still get the bell row unless excluded). Defaults to
   * `sender`; null = a system event.
   */
  actorId?: unknown;
  /** Defaults to `${event}:${entityId}` (one notice per event and record). */
  dedupeKey?: string;
  /** Not told: e.g. the dispatcher who made the booking themselves. */
  excludeUserIds?: unknown[];
  /** Extra fields for the live dashboard event (amount, bookingIds ...). */
  data?: Record<string, unknown>;
};

/**
 * Write a staff notice now: recipients, one insert for all rows, then the
 * live event to each new row's owner. Throws on a database error (a queued
 * job retries; repeats are dropped by the dedupe key). Returns rows written.
 */
export const deliverStaffNotice = async (notice: StaffNotice) => {
  const staff = await staffRecipients({
    route: STAFF_EVENT_ROUTE[notice.event],
    // Staff limited to some Funding Sources hear only about their trips.
    fundingSource: () => noticeFundingSource(notice),
  });
  const excluded = new Set(
    (notice.excludeUserIds ?? []).map((id) => String(id ?? "")),
  );
  const link = dashboardLink(notice.entityType, notice.entityId);
  const dedupeKey = notice.dedupeKey ?? `${notice.event}:${notice.entityId}`;
  const members = staff.filter((member) => !excluded.has(String(member._id)));
  const rows = await createNotificationsOnce(
    members.map((member) => ({
      receiver: member._id,
      sender: notice.sender ?? member._id,
      recipientRole: member.role,
      text: notice.text,
      description: notice.description,
      referenceId: notice.entityId,
      screen: STAFF_SCREEN[notice.entityType] ?? "booking",
      type: "admin",
      event: notice.event,
      entityType: notice.entityType,
      entityId: notice.entityId,
      link,
      dedupeKey,
    })),
  );
  const actorId = actorIdOf(notice.actorId !== undefined ? notice.actorId : notice.sender);
  for (const row of rows) {
    emitToUsers(row.receiver, ADMIN_NOTIFICATION_EVENT, {
      _id: String(row._id),
      text: notice.text,
      description: notice.description,
      event: notice.event,
      entityType: notice.entityType,
      entityId: notice.entityId,
      referenceId: notice.entityId,
      link,
      createdAt: row.createdAt,
      ...notice.data,
      actorId,
    });
  }
  return rows.length;
};

/**
 * Tell the dispatch dashboard: every active super admin, plus every dispatcher
 * whose page access covers the event. Each gets their own stored row (bell,
 * Notifications page, offline users see it later) and the live
 * `admin:notification` socket event in their own room, with `actorId`.
 * Riders and drivers are never recipients.
 *
 * Runs as a job on the notify worker when its queue is up (the request does
 * not wait for the fan-out; returns 0 then), else inline (returns the rows
 * written). Never throws: the caller's work is already done.
 */
export const notifyStaff = async (notice: StaffNotice) => {
  try {
    if (await enqueueStaffJob(STAFF_NOTICE_JOB, { notice })) return 0;
    return await deliverStaffNotice(notice);
  } catch (error) {
    logger.error(`Staff notification "${notice.text}" failed: ${error}`);
    return 0;
  }
};

type NotifyAdminsInput = {
  sender: string;
  text: string;
  description?: string;
  referenceId: string;
  screen?: INotification["screen"];
  type?: INotification["type"];
};

export const notifyAdmins = async ({
  sender,
  text,
  description,
  referenceId,
  screen = "booking",
  type = "user",
}: NotifyAdminsInput) => {
  const admin = await User.findOne({
    role: USER_ROLES.SUPER_ADMIN,
    isBanned: { $ne: true },
    _id: { $ne: sender },
  }).select("_id");

  if (!admin) return;

  await sendNotifications({
    receiver: admin._id,
    sender,
    text,
    description,
    referenceId,
    screen,
    type,
  });
};

/** Socket event the admin dashboard listens to (in each admin's own room). */
export const ADMIN_NOTIFICATION_EVENT = "admin:notification";

/**
 * Tell every active super admin: saved in each one's notification list (so
 * the bell count and Notifications page show it) and sent live by socket
 * (`admin:notification`) so an open dashboard shows it right away.
 * Never throws: the caller's work is already done.
 */
export const notifyAllAdmins = async ({
  sender,
  text,
  description,
  referenceId,
  data,
  event = "operational.alert",
  dedupeKey,
}: Omit<NotifyAdminsInput, "type" | "sender" | "screen"> & {
  sender?: unknown;
  /** Extra fields for the dashboard (e.g. bookingId, amount). */
  data?: Record<string, unknown>;
  event?: NotificationEvent;
  dedupeKey?: string;
}) => {
  await notifyStaff({
    event,
    text,
    description,
    entityType: "booking",
    entityId: referenceId,
    sender,
    // Payment notices may repeat for the same trip (retry after a failure).
    dedupeKey: dedupeKey ?? `${event}:${referenceId}:${Date.now()}`,
    data,
  });
};

type SendPushNotificationInput = {
  userIds: string | string[];
  title: string;
  body: string;
  data?: Record<string, string>;
  /** QA-14 delivery rows to mark when the push is sent. */
  deliveryIds?: string[];
};

const toStringData = (data?: Record<string, string>) => {
  if (!data) return undefined;

  return Object.fromEntries(
    Object.entries(data)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, String(value)]),
  );
};

export const sendPushNotification = async ({
  userIds,
  title,
  body,
  data,
  deliveryIds,
}: SendPushNotificationInput) => {
  const ids = [
    ...new Set(
      (Array.isArray(userIds) ? userIds : [userIds])
        .map((id) => id?.toString().trim())
        .filter(Boolean),
    ),
  ];

  const trimmedTitle = title?.trim();
  const trimmedBody = body?.trim();
  if (!ids.length || !trimmedTitle || !trimmedBody) return;

  await pushNotificationQueue.add(SEND_PUSH_NOTIFICATION_JOB, {
    userIds: ids,
    title: trimmedTitle,
    body: trimmedBody,
    data: toStringData(data),
    ...(deliveryIds?.length ? { deliveryIds } : {}),
  });
};
