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
  STAFF_FANOUT_JOB,
  actorIdOf,
  createNotificationOnce,
  createNotificationsOnce,
  dashboardLink,
  emitToUsers,
  enqueueStaffJob,
  sendPushNotification,
} from "../../../helpers/notificationsHelper";
import { staffRecipients } from "../../../helpers/staffRecipients";
import { User, deviceTokensOf } from "../user";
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
  /**
   * Who did it when they still get the notice (a rider confirming their own
   * request, a dispatcher warned about their own assignment). Only sent as
   * `actorId` on the live staff event, so their dashboard shows no toast.
   */
  causedBy?: unknown;
  excludeUserIds?: unknown[];
  vars?: Record<string, unknown>;
  /** Same key = same notice (defaults to event + record). Add a revision for repeats. */
  dedupeKey?: string;
  /** Only these audiences (e.g. a reminder to the rider only). */
  only?: Audience[];
  /** Only these channels (e.g. a broadcast already pushed, now email/SMS). */
  channels?: Channel[];
  /** Dashboard page for "Open", when the notice is about no single record. */
  link?: string;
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
  staff?: { _id: unknown; role: string }[];
  title: string;
  body: string;
  name?: string;
  skip?: string;
  /**
   * Rider/driver trip notice whose push is off (settings or the person's own
   * choice): still write the in-app list entry, as the old trip pipeline did.
   */
  listOnly?: boolean;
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
const staffFor = (audience: Audience, ev: EffectiveEvent, countyId: unknown) =>
  staffRecipients({
    route: audience === "admin" ? null : ev.staffRoute,
    fundingSource: countyId != null ? async () => ({ countyId }) : undefined,
  });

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
    const actorId = actorIdOf(oid(ctx.actorId ?? ctx.causedBy));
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
      // Trip notices always reach the app's notification list, even when push is off.
      if (ev.category === "trip" && !ctx.channels && !legacy.includes("push") && !wanted.has("push")) {
        jobs.push({ audience: aud, channel: "push", recipient: person._id, title: t, body: bd, name, skip: "channel_off", listOnly: true });
      }
      for (const channel of wanted) {
        if (channel === "dashboard") continue;
        const job: Job = { audience: aud, channel, recipient: person._id, title: t, body: bd, name };
        if (!prefAllows(person, channel, ev)) {
          job.skip = "preference_off";
          if (channel === "push" && ev.category === "trip") job.listOnly = true;
        }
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
          vars: { ...vars, riderName: name, details: ev.callScript ? renderTemplate(ev.callScript, pv) : bd },
          dedupeKey: `rider.unreachable:${baseKey}`,
          // QA 12/22: same actor as the trip notice, so the person who did the
          // action gets no second live toast ("Call the rider"); the bell row stays.
          causedBy: ctx.actorId ?? ctx.causedBy,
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
        if (job.listOnly && job.recipient) {
          await writeListRow(ev, job, { entityType, entityId, actor, dedupe: baseKey }).catch((e: Error) =>
            logger.error(`notify ${key}: list row failed: ${e?.message}`),
          );
        }
        continue;
      }
      result.queued += 1;
      await dispatchJob(ev, job, row._id, {
        entityType,
        entityId,
        actor,
        actorId,
        dedupe: baseKey,
        ...(ctx.link ? { link: ctx.link } : {}),
        ...(b?.bookingStatus ? { bookingStatus: String(b.bookingStatus) } : {}),
      });
    }

    if (ev.ackRequired && ev.urgency === "urgent" && jobs.some((j) => j.channel === "dashboard" && !j.skip)) {
      await scheduleEscalation(baseKey, ev.label, settings.timing.ackEscalationMinutes, { entityType, entityId, details: jobs.find((j) => j.channel === "dashboard")?.body });
    }
  } catch (error) {
    logger.error(`notify ${key} failed: ${(error as Error)?.message}`);
  }
  return result;
};

/** One dashboard notice for a list of staff (run inline or as a queued job). */
export type StaffFanOutJob = {
  deliveryId: string;
  event: string;
  title: string;
  body: string;
  urgency: EffectiveEvent["urgency"];
  ackRequired: boolean;
  entityType?: string;
  entityId?: string;
  link: string;
  /** Sender of the rows (the actor), else each member. */
  sender: string | null;
  /** `actorId` on the live event: who did it, null for system events. */
  actorId: string | null;
  dedupe: string;
  staff: { _id: string; role: string }[];
};

/**
 * Bell rows for every member in one insert (repeats dropped by the unique
 * dedupe key), then the live `admin:notification` only for rows actually
 * written, then the delivery row. Throws on a database error (job retries).
 */
export const processStaffFanOut = async (job: StaffFanOutJob) => {
  const rows = await createNotificationsOnce(
    job.staff.map((member) => ({
      receiver: member._id,
      sender: job.sender ?? member._id,
      recipientRole: member.role,
      text: job.title,
      description: job.body,
      referenceId: job.entityId,
      screen: job.entityType === "driver_application" ? "driver_application" : "booking",
      type: "admin",
      event: job.event,
      entityType: job.entityType,
      entityId: job.entityId,
      link: job.link,
      dedupeKey: job.dedupe,
      urgency: job.urgency,
      ackRequired: job.ackRequired,
    })),
  );
  for (const row of rows) {
    // Passive events: bell only, no toast.
    emitToUsers(row.receiver, ADMIN_NOTIFICATION_EVENT, {
      _id: String(row._id),
      text: job.title,
      description: job.body,
      event: job.event,
      entityType: job.entityType,
      entityId: job.entityId,
      referenceId: job.entityId,
      link: job.link,
      createdAt: row.createdAt,
      urgency: job.urgency,
      ackRequired: job.ackRequired,
      silent: job.urgency === "passive",
      actorId: job.actorId,
    });
  }
  await markDelivery(job.deliveryId, rows.length ? "sent" : "skipped", rows.length ? {} : { reason: "already_notified" });
  return rows.length;
};

/** The person's in-app notification list entry (+ live event), once per notice. */
const writeListRow = async (
  ev: EffectiveEvent,
  job: Job,
  meta: { entityType?: string; entityId?: string; actor: Types.ObjectId | null; dedupe: string },
) => {
  const receiver = job.recipient!;
  const row = await createNotificationOnce({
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
  });
  if (row) emitToUsers(receiver, `get-notification::${receiver}`, row);
};

/** Hands one delivery to its channel. Exported for resend / test send. */
export const dispatchJob = async (
  ev: EffectiveEvent,
  job: Job,
  deliveryId: unknown,
  meta: {
    entityType?: string;
    entityId?: string;
    actor: Types.ObjectId | null;
    /** `actorId` on live staff events (default null: e.g. a test send shows its toast). */
    actorId?: string | null;
    dedupe: string;
    link?: string;
    /** Trip status at send time, for app versions that read it from the push. */
    bookingStatus?: string;
  },
) => {
  try {
    if (job.channel === "dashboard") {
      const link = meta.link ? meta.link : meta.entityType && meta.entityId ? dashboardLink(meta.entityType as NotificationEntityType, meta.entityId) : "/notifications";
      const fanOut: StaffFanOutJob = {
        deliveryId: String(deliveryId),
        event: ev.key,
        title: job.title,
        body: job.body,
        urgency: ev.urgency,
        ackRequired: Boolean(ev.ackRequired && ev.urgency === "urgent"),
        entityType: meta.entityType,
        entityId: meta.entityId,
        link,
        sender: meta.actor ? String(meta.actor) : null,
        actorId: meta.actorId ?? null,
        dedupe: meta.dedupe,
        staff: (job.staff ?? []).map((m) => ({ _id: String(m._id), role: m.role })),
      };
      // Off the request path: the notify worker writes the rows (inline if no queue).
      if (!(await enqueueStaffJob(STAFF_FANOUT_JOB, fanOut))) await processStaffFanOut(fanOut);
      return;
    }
    if (job.channel === "push") {
      const receiver = job.recipient!;
      await writeListRow(ev, job, meta);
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
          // Kept for app versions that read the trip status from the push (old pipeline sent it).
          ...(meta.bookingStatus ? { bookingStatus: meta.bookingStatus } : {}),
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
