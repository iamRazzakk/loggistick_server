import { UnrecoverableError } from "bullmq";
import { USER_ROLES } from "../../../enums/user";
import { FirebaseHelperFMC } from "../../../helpers/firebaseHelperFMC";
import { emitToUsers } from "../../../helpers/notificationsHelper";
import {
  SEND_BROADCAST_JOB,
  notificationQueue,
} from "../../../queue/notification.queue";
import QueryBuilder from "../../builder/queryBuilder";
import { User, deviceTokensOf, removeInvalidFcmTokens } from "../user";
import { Notification } from "../notification";
import { BroadcastAudience, BroadcastChannel } from "./broadcast.interface";
import { Types } from "mongoose";
import { effectiveEvent, getNotifySettings, notify, renderTemplate } from "../notify";
import { smsText } from "../../../services/sms.service";
import { logger } from "../../../shared/logger";
import { BroadcastNotification } from "./broadcast.model";
import { JwtPayload } from "jsonwebtoken";
import { getDataScope } from "../../../helpers/dataScope";
import { riderScopeFilter, staffVisibilityFilter } from "../user";

/**
 * QA-17: who a broadcast may reach, by its sender's data scope. Staff limited
 * to some Funding Sources reach only their riders and the staff they can see;
 * drivers are shared by everyone. {} = no restriction.
 */
export const broadcastScopeFilter = async (sentBy: unknown): Promise<Record<string, unknown>> => {
  const sender = await User.findById(sentBy).select("role").lean<{ role?: string }>();
  if (!sender) return {};
  const actor = { id: String(sentBy), role: sender.role } as JwtPayload;
  const scope = await getDataScope(actor);
  if (!scope) return {};
  return {
    $and: [
      { $or: [{ role: { $ne: USER_ROLES.USER } }, await riderScopeFilter(scope)] },
      { $or: [{ role: { $ne: USER_ROLES.DISPATCHER } }, await staffVisibilityFilter(actor)] },
    ],
  };
};

type SendBroadcastPayload = {
  title: string;
  description: string;
  audience: BroadcastAudience | BroadcastAudience[];
  /** QA-14: riders of these Funding Sources only. */
  countyIds?: string[];
  /** QA-14: these people only (audience roles still filter). */
  userIds?: string[];
  /** QA-14: default push. */
  channels?: BroadcastChannel[];
  sentBy: string;
};

type Targeting = {
  audience: BroadcastAudience[];
  countyIds?: unknown[] | null;
  userIds?: unknown[] | null;
  sentBy?: unknown;
};

const toIds = (values?: unknown[] | null) =>
  (values ?? []).map(String).filter((v) => /^[0-9a-f]{24}$/i.test(v)).map((v) => new Types.ObjectId(v));

/**
 * Who a broadcast reaches: audience roles, not banned, inside the sender's
 * data scope (QA-17), and the optional Funding Source / people targeting.
 * Funding Sources only narrow riders; drivers and dispatchers are unaffected.
 */
export const broadcastRecipientFilter = async (t: Targeting): Promise<Record<string, unknown>> => {
  const and: Record<string, unknown>[] = [];
  const scope = await broadcastScopeFilter(t.sentBy);
  if (Object.keys(scope).length) and.push(scope);
  const counties = toIds(t.countyIds);
  if (counties.length) and.push({ $or: [{ role: { $ne: USER_ROLES.USER } }, { county: { $in: counties } }] });
  const people = toIds(t.userIds);
  if (t.userIds?.length) and.push({ _id: { $in: people } });
  return {
    role: { $in: audienceRoles(t.audience) },
    isBanned: false,
    ...(and.length ? { $and: and } : {}),
  };
};

const channelsOf = (channels?: BroadcastChannel[] | null): BroadcastChannel[] =>
  channels?.length ? [...new Set(channels)] : ["push"];

const normalizeAudience = (
  audience: BroadcastAudience | BroadcastAudience[],
): BroadcastAudience[] => {
  const values = [...new Set(Array.isArray(audience) ? audience : [audience])];
  if (values.includes("ALL")) return ["ALL"];
  return values;
};

/** In-app rows are written in batches of this size (one round trip each). */
const INSERT_BATCH = 1000;

/**
 * "ALL" means the app users: riders and drivers. Dispatchers only get a
 * broadcast when "DISPATCHER" is chosen explicitly, so rider/driver news
 * never lands in the dispatch dashboard by accident.
 */
export const audienceRoles = (audience: BroadcastAudience[]) =>
  audience.includes("ALL") ? [USER_ROLES.USER, USER_ROLES.DRIVER] : (audience as string[] as USER_ROLES[]);

/**
 * Who a broadcast actually reaches on these channels. Push goes only to people
 * with notifications on; email / SMS (sent through notify) to everyone in the
 * targeting. Used by sending, preview and the audience counts, so the numbers
 * the dashboard shows cannot drift from who gets it.
 */
const reachFilter = (
  base: Record<string, unknown>,
  channels: BroadcastChannel[],
): Record<string, unknown> =>
  channels.some((c) => c !== "push") ? base : { ...base, isPushNotificationEnabled: true };

/** People reached per role (only the roles of the targeting's audience). */
const countRecipientsByRole = async (t: Targeting, channels: BroadcastChannel[]) => {
  const filter = reachFilter(await broadcastRecipientFilter(t), channels);
  const roles = audienceRoles(t.audience);
  const counts = await Promise.all(roles.map((role) => User.countDocuments({ ...filter, role })));
  const byRole: Record<string, number> = {};
  roles.forEach((role, i) => (byRole[role] = counts[i]));
  return { byRole, recipients: counts.reduce((sum, n) => sum + n, 0) };
};

/**
 * Everyone who gets this broadcast, with their push token, in ONE query.
 * (Was two scans of the same users: one for tokens, one for ids.)
 */
const collectRecipients = async (t: Targeting) => {
  const users = await User.find(reachFilter(await broadcastRecipientFilter(t), ["push"]))
    .select("_id role fcmToken +fcmTokens")
    .lean<{ _id: unknown; role?: string; fcmToken?: string | null; fcmTokens?: string[] }[]>();
  // Every device of every recipient (QA-08).
  const tokens = deviceTokensOf(users);
  return { users, tokens };
};

const removeInvalidTokens = (tokens: string[]) => removeInvalidFcmTokens(tokens);

const sendBroadcast = async (payload: SendBroadcastPayload) => {
  const title = payload.title.trim();
  const description = payload.description.trim();
  const audience = normalizeAudience(payload.audience);

  const notification = await BroadcastNotification.create({
    title,
    description,
    audience,
    ...(payload.countyIds?.length ? { countyIds: payload.countyIds } : {}),
    ...(payload.userIds?.length ? { userIds: payload.userIds } : {}),
    channels: channelsOf(payload.channels),
    sentBy: payload.sentBy,
    successCount: 0,
    failureCount: 0,
    status: "queued",
  });

  try {
    await notificationQueue.add(
      SEND_BROADCAST_JOB,
      { notificationId: String(notification._id) },
      { jobId: String(notification._id) },
    );
  } catch (error) {
    await BroadcastNotification.findByIdAndDelete(notification._id);
    throw error;
  }

  return notification;
};

const processBroadcast = async (notificationId: string) => {
  const notification = await BroadcastNotification.findById(notificationId);
  if (!notification) {
    throw new UnrecoverableError("Broadcast notification was not found.");
  }

  if (notification.status === "sent") return;

  const referenceId = notification._id.toString();
  const targeting: Targeting = {
    audience: notification.audience,
    countyIds: notification.countyIds,
    userIds: notification.userIds,
    sentBy: notification.sentBy,
  };
  const channels = channelsOf(notification.channels);

  // QA-14 N-111/112: email / SMS through notify (preferences, consent, test
  // mode, delivery log). Push stays below. Deduplicated per broadcast + person,
  // so a retried job sends nothing twice.
  const extra = channels.filter((c): c is "email" | "sms" => c === "email" || c === "sms");
  if (extra.length) {
    const people = await User.find(await broadcastRecipientFilter(targeting)).select("_id").lean<{ _id: unknown }[]>();
    for (const person of people) {
      await notify("announcement", {
        userId: person._id,
        only: ["user"],
        channels: extra,
        entityType: "broadcast",
        entityId: referenceId,
        actorId: notification.sentBy,
        vars: { name: notification.title, details: notification.description },
        dedupeKey: `announcement:${referenceId}:${String(person._id)}`,
      });
    }
    logger.info(`Broadcast ${referenceId}: ${extra.join("/")} to ${people.length} people`);
  }

  if (!channels.includes("push")) {
    notification.status = "sent";
    await notification.save();
    return;
  }

  const { users, tokens } = await collectRecipients(targeting);

  // A retried job (worker crash mid-way) must not notify people twice.
  // Push is sent before any in-app row is written, so existing rows also mean
  // the push already went out.
  const alreadyNotified = new Set(
    (
      await Notification.distinct("receiver", {
        referenceId,
        screen: "push_notification",
      })
    ).map(String),
  );

  if (alreadyNotified.size === 0) {
    const delivery = await FirebaseHelperFMC.sendNotificationToUsers({
      tokens,
      title: notification.title,
      body: notification.description,
      data: {
        audience: notification.audience.join(","),
      },
    });
    await removeInvalidTokens(delivery.invalidTokens);
    notification.successCount = delivery.successCount;
    notification.failureCount = delivery.failureCount;
  }

  // In-app notifications: batched insertMany (was one awaited create + emit
  // per user, i.e. N sequential round trips). Same document and socket event
  // as sendNotifications, so the apps see no difference.
  const pending = users.filter((user) => !alreadyNotified.has(String(user._id)));
  for (let i = 0; i < pending.length; i += INSERT_BATCH) {
    const docs = pending.slice(i, i + INSERT_BATCH).map((user) => ({
      text: notification.title,
      description: notification.description,
      receiver: user._id,
      sender: notification.sentBy,
      read: false,
      referenceId,
      screen: "push_notification" as const,
      type: "admin" as const,
      recipientRole: user.role,
      event: "broadcast" as const,
      entityType: "broadcast" as const,
      entityId: referenceId,
    }));
    const inserted = await Notification.insertMany(docs, { ordered: false });
    for (const doc of inserted) {
      const receiver = String(doc.receiver);
      emitToUsers(receiver, `get-notification::${receiver}`, doc);
    }
  }

  notification.status = "sent";
  await notification.save();
};

/**
 * QA-14: how many people a broadcast would reach (by role) and the text, with
 * nothing sent. Same targeting and data scope as sending.
 */
const previewBroadcast = async (payload: SendBroadcastPayload) => {
  const audience = normalizeAudience(payload.audience);
  const channels = channelsOf(payload.channels);
  const { byRole, recipients } = await countRecipientsByRole(
    { audience, countyIds: payload.countyIds, userIds: payload.userIds, sentBy: payload.sentBy },
    channels,
  );
  const title = payload.title.trim();
  const body = payload.description.trim();
  // The text message exactly as notify("announcement") sends it: the
  // announcement template body (admin-editable), no title, with the prefix.
  const template = effectiveEvent("announcement", await getNotifySettings())?.templates.user;
  const smsBody = template ? renderTemplate(template.body, { name: title, details: body }) : body;
  return { recipients, byRole, sample: { title, body, sms: smsText(smsBody), smsIncludesTitle: false } };
};

/**
 * QA-14 retest: the count on each audience card of the New Push Notification
 * dialog, from the same targeting + reach rule as preview and sending
 * (countRecipientsByRole). "ALL" = riders + drivers, as audienceRoles says.
 */
const getAudienceCounts = async (payload: {
  countyIds?: string[];
  channels?: BroadcastChannel[];
  sentBy: string;
}): Promise<Record<BroadcastAudience, number>> => {
  const { byRole } = await countRecipientsByRole(
    {
      audience: ["USER", "DRIVER", "DISPATCHER"],
      countyIds: payload.countyIds,
      sentBy: payload.sentBy,
    },
    channelsOf(payload.channels),
  );
  const of = (role: USER_ROLES) => byRole[role] ?? 0;
  return {
    USER: of(USER_ROLES.USER),
    DRIVER: of(USER_ROLES.DRIVER),
    DISPATCHER: of(USER_ROLES.DISPATCHER),
    ALL: audienceRoles(["ALL"]).reduce((sum, role) => sum + of(role), 0),
  };
};

const markBroadcastFailed = async (notificationId: string) => {
  await BroadcastNotification.updateOne(
    { _id: notificationId, status: { $ne: "sent" } },
    { $set: { status: "failed" } },
  );
};

const getBroadcasts = async (query: Record<string, unknown>, user?: JwtPayload) => {
  // Staff limited to some Funding Sources see the broadcasts they sent.
  const base = (await getDataScope(user)) ? { $and: [{ sentBy: user!.id }] } : {};
  const data = new QueryBuilder(BroadcastNotification.find(base), query)
    .sort()
    .paginate()
    .fields()
    .populate(["sentBy"], { sentBy: "firstName lastName email role" });

  const [result, meta] = await Promise.all([
    data.modelQuery.exec(),
    data.getPaginationInfo(),
  ]);

  return { result, meta };
};

export const BroadcastNotificationService = {
  sendBroadcast,
  previewBroadcast,
  getAudienceCounts,
  processBroadcast,
  markBroadcastFailed,
  getBroadcasts,
};
