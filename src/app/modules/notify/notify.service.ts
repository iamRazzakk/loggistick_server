/**
 * QA-14: the one entry point features call when something happens:
 *
 *   void notify("trip.approved", { booking, actorId: user.id });
 *
 * It looks up the event in the catalog (with the admin's settings), finds the
 * people (rider, driver, the account, staff by page access + Funding Source
 * scope), applies preferences / consent / verified contact / test mode, writes
 * one delivery row per person and channel (deduplicated) and hands each to its
 * channel: in-app + push, email, SMS (queues), staff dashboard (bell + toast).
 *
 * Never throws: the caller's work is already saved.
 */
import { Types } from "mongoose";
import { USER_ROLES } from "../../../enums/user";
import config from "../../../config";
import { logger } from "../../../shared/logger";
import { emailTemplate } from "../../../shared/emailTemplate";
import { emailQueue } from "../../../queue/email.queue";
import { smsQueue, SEND_SMS_JOB } from "../../../queue/sms.queue";
import { maskPhone, smsConfigured, toE164 } from "../../../services/sms.service";
import {
  ADMIN_NOTIFICATION_EVENT,
  createNotificationOnce,
  dashboardLink,
  emitToUsers,
  sendPushNotification,
} from "../../../helpers/notificationsHelper";
import { getDispatcherAllowedSet } from "../../../helpers/dispatcherRouteCache";
import { getDataScope, isFundingSourceInScope } from "../../../helpers/dataScope";
import { hasPermission } from "../../../util/permissionRouteList";
import { User, holdsRoleFilter, deviceTokensOf } from "../user";
import type { NotificationEntityType } from "../notification";
import { Audience, Channel, STAFF_AUDIENCES, renderTemplate } from "./notify.catalog";
import { INotifySettings, NotificationDelivery } from "./notify.model";
import { EffectiveEvent, effectiveEvent, getNotifySettings } from "./notify.settings";
import { bookingVars, BookingForNotice } from "./notify.vars";
import { scheduleEscalation } from "./notify.scheduler";

export type NotifyContext = {
  /** Trip the event is about: fills rider, driver, Funding Source and {{trip}} variables. */
  booking?: BookingForNotice;
  entityType?: NotificationEntityType;
  entityId?: unknown;
  riderId?: unknown;
  driverId?: unknown;
  /** The account the event is about (audience "user"). */
  userId?: unknown;
  /** Funding Source, so scoped dispatchers only hear about theirs. */
  countyId?: unknown;
  /** Who did it: gets no notice, and is the sender of in-app rows. */
  actorId?: unknown;
  excludeUserIds?: unknown[];
  vars?: Record<string, unknown>;
  /** Same key = same notice (defaults to event + record). Add a revision for repeats. */
  dedupeKey?: string;
  /** Only these audiences (e.g. a reminder to the rider only). */
  only?: Audience[];
  /** Only these channels (e.g. a broadcast already pushed, now email/SMS). */
  channels?: Channel[];
  /** Resend / test: ignore the legacy list (send every channel). */
  includeLegacy?: boolean;
};

type Person = {
  _id: Types.ObjectId;
  role?: string;
  email?: string;
  contact?: string;
  firstName?: string;
  lastName?: string;
  isBanned?: boolean;
  isPushNotificationEnabled?: boolean;
  notificationPrefs?: Partial<Record<"push" | "email" | "sms", Record<string, boolean>>>;
  smsConsent?: { granted?: boolean; revokedAt?: Date | null };
  fcmToken?: string | null;
  fcmTokens?: string[];
};

const PERSON_FIELDS =
  "role email contact firstName lastName isBanned isPushNotificationEnabled notificationPrefs smsConsent fcmToken +fcmTokens";

const oid = (v: unknown) => {
  const s = v == null ? "" : String((v as { _id?: unknown })?._id ?? v);
  return Types.ObjectId.isValid(s) ? new Types.ObjectId(s) : null;
};

export const maskEmail = (email: string) => {
  const [user, domain] = email.split("@");
  if (!domain) return "•••";
  return `${user.slice(0, 2)}•••@${domain}`;
};

const fullName = (p?: { firstName?: string; lastName?: string } | null) =>
  [p?.firstName, p?.lastName].map((s) => s?.trim()).filter(Boolean).join(" ");

/** The person may get this channel for this category (mandatory events skip prefs). */
const prefAllows = (p: Person, channel: "push" | "email" | "sms", ev: EffectiveEvent) =>
  ev.mandatory || p.notificationPrefs?.[channel]?.[ev.category] !== false;

const hasSmsConsent = (p: Person) => Boolean(p.smsConsent?.granted && !p.smsConsent?.revokedAt);

type Job = {
  audience: Audience;
  channel: Channel;
  recipient: Types.ObjectId | null;
  /** email address or phone for email/sms; staff list for dashboard. */
  to?: string;
  staff?: { _id: Types.ObjectId; role: string }[];
  title: string;
  body: string;
  name?: string;
  skip?: string;
};

const createDelivery = async (
  ev: EffectiveEvent,
  ctx: { entityType?: string; entityId?: string },
  job: Job,
  dedupeKey: string,
) => {
  try {
    return await NotificationDelivery.create({
      event: ev.key,
      ids: ev.ids,
      entityType: ctx.entityType,
      entityId: ctx.entityId,
      audience: job.audience,
      channel: job.channel,
      recipient: job.recipient,
      to: job.to ? (job.channel === "sms" ? maskPhone(job.to) : job.channel === "email" ? maskEmail(job.to) : job.to) : undefined,
      status: job.skip ? "skipped" : "queued",
      reason: job.skip,
      title: job.title,
      body: job.body,
      urgency: ev.urgency,
      dedupeKey,
    });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) return null; // already sent
    throw error;
  }
};

export const markDelivery = async (
  id: unknown,
  status: "sent" | "failed" | "skipped",
  extra: { reason?: string; providerId?: string } = {},
) => {
  try {
    const at = status === "sent" ? { sentAt: new Date() } : status === "failed" ? { failedAt: new Date() } : {};
    await NotificationDelivery.updateOne(
      { _id: oid(id) },
      { $set: { status, ...at, ...extra }, $inc: { attempts: status === "skipped" ? 0 : 1 } },
    );
  } catch (error) {
    logger.error(`Delivery status not saved: ${(error as Error)?.name}`);
  }
};

/** Super admins, plus dispatchers allowed on the page and inside their data scope. */
const staffFor = async (audience: Audience, ev: EffectiveEvent, countyId: unknown) => {
  const admins = await User.find({ isBanned: { $ne: true }, role: USER_ROLES.SUPER_ADMIN })
    .select("_id role")
    .lean<{ _id: Types.ObjectId; role: string }[]>();
  if (audience === "admin" || !ev.staffRoute) return admins;
  const dispatchers = await User.find({ isBanned: { $ne: true }, ...holdsRoleFilter(USER_ROLES.DISPATCHER) })
    .select("_id")
    .lean<{ _id: Types.ObjectId }[]>();
  const allowed: { _id: Types.ObjectId; role: string }[] = [];
  for (const d of dispatchers) {
    const set = await getDispatcherAllowedSet(String(d._id));
    if (!hasPermission(set, ev.staffRoute, "view")) continue;
    if (countyId != null) {
      const scope = await getDataScope({ id: String(d._id), role: USER_ROLES.DISPATCHER });
      if (scope && !isFundingSourceInScope(scope, countyId)) continue;
    }
    allowed.push({ _id: d._id, role: USER_ROLES.DISPATCHER });
  }
  return [...admins, ...allowed];
};

/** Staff email / SMS go to the routing lists, never to every employee. */
const staffAddresses = (audience: Audience, ev: EffectiveEvent, s: INotifySettings, kind: "email" | "sms") => {
  const r = s.routing;
  if (kind === "sms") return audience === "admin" ? r.adminPhones : r.dispatchPhones;
  if (audience === "dispatch") {
    return r.dispatchEmails.length ? r.dispatchEmails : config.notify.dispatchEmail ? [config.notify.dispatchEmail] : [];
  }
  if (ev.category === "payment" && r.financeEmails.length) return r.financeEmails;
  if (ev.category === "system" && r.systemEmails.length) return r.systemEmails;
  return r.adminEmails;
};

const templateFor = (ev: EffectiveEvent, audience: Audience) =>
  STAFF_AUDIENCES.includes(audience) ? ev.templates.staff : ev.templates[audience as "rider" | "driver" | "user"];

const pushScreen = (entityType?: string) =>
  entityType === "booking" || entityType === "booking_series"
    ? "booking"
    : entityType === "driver_application"
      ? "driver_application"
      : "push_notification";

export type NotifyResult = { event: string; queued: number; skipped: number };

export const notify = async (key: string, ctx: NotifyContext = {}): Promise<NotifyResult> => {
  const result: NotifyResult = { event: key, queued: 0, skipped: 0 };
  try {
    const settings = await getNotifySettings();
    const ev = effectiveEvent(key, settings);
    if (!ev) {
      logger.warn(`notify: unknown event ${key}`);
      return result;
    }
    if (!ev.enabled) return result;

    const b = ctx.booking;
    const vars: Record<string, unknown> = { ...(b ? await bookingVars(b) : {}), ...(ctx.vars ?? {}) };
    const entityType = ctx.entityType ?? (b ? "booking" : undefined);
    const entityId = String(ctx.entityId ?? (b ? (b._id as unknown) : "") ?? "") || undefined;
    const countyId = ctx.countyId ?? b?.countyId;
    const baseKey = ctx.dedupeKey ?? `${key}:${entityId ?? ""}`;
    const actor = oid(ctx.actorId);
    const excluded = new Set([...(ctx.excludeUserIds ?? []), ctx.actorId].map((v) => String(oid(v) ?? "")).filter(Boolean));

    const ids: Partial<Record<Audience, Types.ObjectId | null>> = {
      rider: oid(ctx.riderId ?? b?.userId),
      driver: oid(ctx.driverId ?? b?.driverId),
      user: oid(ctx.userId),
    };

    const jobs: Job[] = [];
    for (const [aud, chans] of Object.entries(ev.channels) as [Audience, Channel[]][]) {
      if (ctx.only && !ctx.only.includes(aud)) continue;
      const legacy = ctx.includeLegacy ? [] : ev.legacy?.[aud] ?? [];
      const channels = chans.filter((c) => !legacy.includes(c) && (!ctx.channels || ctx.channels.includes(c)));
      if (!channels.length) continue;
      const tpl = templateFor(ev, aud);
      if (!tpl) continue;
      const title = renderTemplate(tpl.title, vars);
      const body = renderTemplate(tpl.body, vars);

      if (STAFF_AUDIENCES.includes(aud)) {
        for (const channel of channels) {
          if (channel === "dashboard") {
            const staff = (await staffFor(aud, ev, countyId)).filter((m) => !excluded.has(String(m._id)));
            jobs.push({ audience: aud, channel, recipient: null, staff, to: `${staff.length} staff`, title, body, skip: staff.length ? undefined : "no_staff" });
          } else if (channel === "email" || channel === "sms") {
            const list = staffAddresses(aud, ev, settings, channel);
            if (!list.length) jobs.push({ audience: aud, channel, recipient: null, title, body, skip: "no_routing_address" });
            for (const to of list) jobs.push({ audience: aud, channel, recipient: null, to, title, body, name: "team" });
          }
        }
        continue;
      }

      const id = ids[aud];
      if (!id || excluded.has(String(id))) continue;
      const person = await User.findById(id).select(PERSON_FIELDS).lean<Person>();
      if (!person || (person.isBanned && !ev.mandatory)) continue;
      const name = fullName(person);
      const pv = { ...vars, name: vars.name ?? name };
      const t = renderTemplate(tpl.title, pv);
      const bd = renderTemplate(tpl.body, pv);
      const hasApp = deviceTokensOf([person]).length > 0;
      const wanted = new Set(channels);
      // No app: important notices fall back to SMS when the person agreed to texts.
      if (wanted.has("push") && !hasApp && !wanted.has("sms") && ev.urgency !== "passive" && hasSmsConsent(person)) {
        wanted.add("sms");
      }
      for (const channel of wanted) {
        if (channel === "dashboard") continue;
        const job: Job = { audience: aud, channel, recipient: person._id, title: t, body: bd, name };
        if (!prefAllows(person, channel, ev)) job.skip = "preference_off";
        else if (channel === "email") {
          if (!person.email) job.skip = "no_email";
          else job.to = person.email;
        } else if (channel === "sms") {
          const phone = toE164(person.contact);
          if (!phone) job.skip = "no_phone";
          else if (!hasSmsConsent(person)) job.skip = "no_sms_consent";
          else job.to = phone;
        }
        jobs.push(job);
      }
      // Rider with no app and no texts: dispatch should call about trip notices.
      if (aud === "rider" && ev.category === "trip" && ev.urgency !== "passive" && !hasApp && !hasSmsConsent(person) && key !== "rider.unreachable") {
        void notify("rider.unreachable", {
          entityType,
          entityId,
          countyId,
          vars: { ...vars, riderName: name, details: bd },
          dedupeKey: `rider.unreachable:${baseKey}`,
        });
      }
    }

    // Test mode: email/SMS only to the test addresses.
    const test = settings.testMode;
    for (const job of jobs) {
      if (job.skip || !test.enabled || (job.channel !== "email" && job.channel !== "sms")) continue;
      const list = job.channel === "email" ? test.emails : test.phones;
      if (list[0]) job.to = job.channel === "sms" ? toE164(list[0]) ?? list[0] : list[0];
      else job.skip = "test_mode_no_address";
    }

    for (const job of jobs) {
      if (job.channel === "sms" && !job.skip && !smsConfigured()) job.skip = "not_configured";
      const dedupe = `${baseKey}:${job.audience}:${job.recipient ?? job.to ?? ""}:${job.channel}`;
      const row = await createDelivery(ev, { entityType, entityId }, job, dedupe);
      if (!row) continue;
      if (job.skip) {
        result.skipped += 1;
        continue;
      }
      result.queued += 1;
      await dispatchJob(ev, job, row._id, { entityType, entityId, actor, dedupe: baseKey });
    }

    if (ev.ackRequired && ev.urgency === "urgent" && jobs.some((j) => j.channel === "dashboard" && !j.skip)) {
      await scheduleEscalation(baseKey, ev.label, settings.timing.ackEscalationMinutes, { entityType, entityId, details: jobs.find((j) => j.channel === "dashboard")?.body });
    }
  } catch (error) {
    logger.error(`notify ${key} failed: ${(error as Error)?.message}`);
  }
  return result;
};

/** Hands one delivery to its channel. Exported for resend / test send. */
export const dispatchJob = async (
  ev: EffectiveEvent,
  job: Job,
  deliveryId: unknown,
  meta: { entityType?: string; entityId?: string; actor: Types.ObjectId | null; dedupe: string },
) => {
  try {
    if (job.channel === "dashboard") {
      const link = meta.entityType && meta.entityId ? dashboardLink(meta.entityType as NotificationEntityType, meta.entityId) : "/notifications";
      let delivered = 0;
      for (const member of job.staff ?? []) {
        const row = await createNotificationOnce({
          receiver: member._id,
          sender: meta.actor ?? member._id,
          recipientRole: member.role,
          text: job.title,
          description: job.body,
          referenceId: meta.entityId,
          screen: meta.entityType === "driver_application" ? "driver_application" : "booking",
          type: "admin",
          event: ev.key,
          entityType: meta.entityType,
          entityId: meta.entityId,
          link,
          dedupeKey: meta.dedupe,
          urgency: ev.urgency,
          ackRequired: Boolean(ev.ackRequired && ev.urgency === "urgent"),
        });
        if (!row) continue;
        delivered += 1;
        // Passive events: bell only, no toast.
        emitToUsers(member._id, ADMIN_NOTIFICATION_EVENT, {
          _id: String(row._id),
          text: job.title,
          description: job.body,
          event: ev.key,
          entityType: meta.entityType,
          entityId: meta.entityId,
          referenceId: meta.entityId,
          link,
          createdAt: row.createdAt,
          urgency: ev.urgency,
          ackRequired: Boolean(ev.ackRequired && ev.urgency === "urgent"),
          silent: ev.urgency === "passive",
        });
      }
      await markDelivery(deliveryId, delivered ? "sent" : "skipped", delivered ? {} : { reason: "already_notified" });
      return;
    }
    if (job.channel === "push") {
      const receiver = job.recipient!;
      await createNotificationOnce({
        receiver,
        sender: meta.actor ?? receiver,
        recipientRole: job.audience === "driver" ? USER_ROLES.DRIVER : undefined,
        text: job.title,
        description: job.body,
        referenceId: meta.entityId,
        screen: pushScreen(meta.entityType),
        type: "user",
        event: ev.key,
        entityType: meta.entityType,
        entityId: meta.entityId,
        dedupeKey: meta.dedupe,
      }).then((row) => {
        if (row) emitToUsers(receiver, `get-notification::${receiver}`, row);
      });
      await sendPushNotification({
        userIds: String(receiver),
        title: job.title,
        body: job.body,
        data: {
          screen: pushScreen(meta.entityType),
          type: ev.key,
          event: ev.key,
          referenceId: meta.entityId ?? "",
          ...(meta.entityType === "booking" ? { tripId: meta.entityId ?? "" } : {}),
        },
        deliveryIds: [String(deliveryId)],
      });
      return;
    }
    if (job.channel === "email") {
      const mail = emailTemplate.notice({ email: job.to!, name: job.name ?? "", subject: `LOGISS RIDES: ${job.title}`, body: job.body });
      await emailQueue.add("send-email", { ...mail, type: "notify", deliveryId: String(deliveryId) });
      return;
    }
    if (job.channel === "sms") {
      await smsQueue.add(SEND_SMS_JOB, { deliveryId: String(deliveryId), to: job.to!, body: job.body });
    }
  } catch (error) {
    await markDelivery(deliveryId, "failed", { reason: (error as Error)?.name || "QueueError" });
  }
};
