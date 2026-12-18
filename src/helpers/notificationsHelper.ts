import { USER_ROLES } from "../enums/user";
import {
  INotification,
  Notification,
  NotificationEntityType,
  NotificationEvent,
} from "../app/modules/notification";
import { DispatcherFrontendRoute, hasPermission } from "../util/permissionRouteList";
import { User, holdsRoleFilter } from "../app/modules/user";
import { getDispatcherAllowedSet } from "./dispatcherRouteCache";
import {
  pushNotificationQueue,
  SEND_PUSH_NOTIFICATION_JOB,
} from "../queue/pushNotification.queue";
import { logger } from "../shared/logger";
import { userRoom } from "./socketRooms";
import { getDataScope, isFundingSourceInScope } from "./dataScope";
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
 * Store a notification once. With a dedupeKey a second call for the same
 * receiver (retry, double submit) returns null instead of a duplicate row.
 * A trip notice (screen "booking" + referenceId) also gets entityType /
 * entityId / link, so every client can open the record.
 */
export const createNotificationOnce = async (
  data: Record<string, any>,
): Promise<(INotification & { _id: unknown }) | null> => {
  const doc = { ...data };
  if (!doc.entityType && doc.screen === "booking" && doc.referenceId) {
    doc.entityType = "booking";
    doc.entityId = String(doc.referenceId);
  }
  if (!doc.link && doc.entityType && doc.entityId) {
    doc.link = appLink(doc.entityType, String(doc.entityId));
  }
  try {
    return (await Notification.create(doc)) as never;
  } catch (error) {
    if (doc.dedupeKey && isDuplicate(error)) return null;
    throw error;
  }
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
  /** Defaults to `${event}:${entityId}` (one notice per event and record). */
  dedupeKey?: string;
  /** Not told: e.g. the dispatcher who made the booking themselves. */
  excludeUserIds?: unknown[];
  /** Extra fields for the live dashboard event (amount, bookingIds ...). */
  data?: Record<string, unknown>;
};

/**
 * Tell the dispatch dashboard: every active super admin, plus every dispatcher
 * whose page access covers the event. Each gets their own stored row (bell,
 * Notifications page, offline users see it later) and the live
 * `admin:notification` socket event in their own room. Riders and drivers are
 * never recipients. Never throws: the caller's work is already done.
 */
export const notifyStaff = async (notice: StaffNotice) => {
  try {
    const route = STAFF_EVENT_ROUTE[notice.event];
    const admins = await User.find({ isBanned: { $ne: true }, role: USER_ROLES.SUPER_ADMIN })
      .select("_id role")
      .lean<{ _id: unknown; role: string }[]>();
    // Dispatchers who may view the page: page list or role (QA-17), and
    // riders/drivers with added dashboard access (QA-18).
    const dispatchers = route
      ? await User.find({ isBanned: { $ne: true }, ...holdsRoleFilter(USER_ROLES.DISPATCHER) })
          .select("_id")
          .lean<{ _id: unknown }[]>()
      : [];
    const allowed: { _id: unknown; role: string }[] = [];
    // Looked up once, and only when a dispatcher with a limited scope needs it.
    let trip: Promise<{ countyId: unknown } | undefined> | undefined;
    for (const d of dispatchers) {
      const set = await getDispatcherAllowedSet(String(d._id));
      if (!hasPermission(set, route!, "view")) continue;
      // Staff limited to some Funding Sources hear only about their trips.
      const scope = await getDataScope({ id: String(d._id), role: USER_ROLES.DISPATCHER });
      if (scope) {
        trip ??= noticeFundingSource(notice);
        const record = await trip;
        if (record && !isFundingSourceInScope(scope, record.countyId)) continue;
      }
      allowed.push({ _id: d._id, role: USER_ROLES.DISPATCHER });
    }
    const staff = [...admins, ...allowed];
    const excluded = new Set(
      (notice.excludeUserIds ?? []).map((id) => String(id ?? "")),
    );
    const link = dashboardLink(notice.entityType, notice.entityId);
    const dedupeKey = notice.dedupeKey ?? `${notice.event}:${notice.entityId}`;
    let delivered = 0;
    for (const member of staff) {
      if (excluded.has(String(member._id))) continue;
      const row = await createNotificationOnce({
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
      });
      if (!row) continue;
      delivered += 1;
      emitToUsers(member._id, ADMIN_NOTIFICATION_EVENT, {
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
      });
    }
    return delivered;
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
