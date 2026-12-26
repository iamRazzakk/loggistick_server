/**
 * Notification Management (dashboard) and personal notification preferences.
 */
import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import { Types } from "mongoose";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { SystemLogServices } from "../systemLog";
import { Notification } from "../notification";
import { User, assertRiderInScope } from "../user";
import { getDataScope } from "../../../helpers/dataScope";
import { smsConfigured, smsKeyword, toE164 } from "../../../services/sms.service";
import config from "../../../config";
import type { SystemLogChange } from "../systemLog";
import {
  AUDIENCES,
  Audience,
  CATEGORIES,
  NOTIFY_EVENTS,
  NOT_APPLICABLE,
  STAFF_AUDIENCES,
  renderTemplate, ESCALATION_PREFIX } from "./notify.catalog";
import { EventOverride, INotifySettings, NotificationDelivery } from "./notify.model";
import { effectiveEvent, getNotifySettings, updateNotifySettings } from "./notify.settings";
import { dispatchJob, maskEmail } from "./notify.service";

const SAMPLE_VARS = {
  tripNo: "LOGISS-A1B2C3",
  date: "12/24/2026",
  time: "10:30 AM",
  riderName: "Jane Rider",
  driverName: "John Driver",
  amount: "$5.00",
  reason: "Sample reason",
  pickup: "100 Main St",
  dropoff: "200 Oak Ave",
  changes: "pickup time 10:30 AM → 11:00 AM",
  name: "Jane Rider",
  count: 3,
  documentName: "Driver's license",
  vehicle: "Toyota Sienna (ABC123)",
  days: 7,
  minutes: 15,
  fundingSource: "Sample County",
  details: "Sample details.",
};

/** Catalog with the admin's settings applied, for the settings page. */
export const getCatalog = async () => {
  const settings = await getNotifySettings();
  const events = Object.keys(NOTIFY_EVENTS).map((key) => {
    const def = NOTIFY_EVENTS[key];
    const eff = effectiveEvent(key, settings)!;
    return {
      key,
      ids: def.ids,
      label: def.label,
      category: def.category,
      mandatory: Boolean(def.mandatory),
      ackRequired: Boolean(def.ackRequired),
      enabled: eff.enabled,
      urgency: eff.urgency,
      defaultUrgency: def.urgency,
      /** Channels the matrix allows per audience. */
      allowedChannels: def.channels,
      channels: eff.channels,
      legacy: def.legacy ?? {},
      templates: eff.templates,
      defaultTemplates: def.templates,
      staffRoute: def.staffRoute ?? null,
    };
  });
  return {
    events,
    notApplicable: NOT_APPLICABLE,
    categories: CATEGORIES,
    settings: { timing: settings.timing, routing: settings.routing, testMode: settings.testMode, willCallLimits: settings.willCallLimits },
    providers: {
      sms: smsConfigured(),
      email: Boolean(config.email.host && config.email.user),
      dispatchEmail: Boolean(config.notify.dispatchEmail),
    },
    variables: Object.keys(SAMPLE_VARS),
  };
};

const MAX_LOG_CHANGES = 60;
const MAX_LOG_TEXT = 500;
const TEMPLATE_WHO = ["rider", "driver", "user", "staff"] as const;

const listText = (list: string[] | undefined) => (list?.length ? list.join(", ") : "none");

/** "default" / "custom" per text, never the text itself. */
const textState = (o: EventOverride | undefined, who: (typeof TEMPLATE_WHO)[number]) =>
  o?.templates?.[who]?.title?.trim() || o?.templates?.[who]?.body?.trim() ? "custom" : "default";

const sameText = (a: EventOverride | undefined, b: EventOverride | undefined, who: (typeof TEMPLATE_WHO)[number]) =>
  (a?.templates?.[who]?.title?.trim() ?? "") === (b?.templates?.[who]?.title?.trim() ?? "") &&
  (a?.templates?.[who]?.body?.trim() ?? "") === (b?.templates?.[who]?.body?.trim() ?? "");

/**
 * Audit entries for a settings save: effective before -> after values of the
 * paths that were written. Event text is reported as default / custom only,
 * routing and test lists as counts (no addresses).
 */
export const describeSettingsChanges = (
  before: INotifySettings,
  after: INotifySettings,
  changedKeys: string[],
): SystemLogChange[] => {
  const changes: SystemLogChange[] = [];
  const add = (field: string, b: unknown, a: unknown) => {
    if (JSON.stringify(b) !== JSON.stringify(a)) changes.push({ field, before: b, after: a });
  };
  const seenEvents = new Set<string>();
  for (const path of changedKeys) {
    if (path.startsWith("events.")) {
      // Paths are per field ("events.trip.requested.urgency").
      const key = Object.keys(NOTIFY_EVENTS).find((k) => path === `events.${k}` || path.startsWith(`events.${k}.`));
      if (!key || seenEvents.has(key)) continue;
      seenEvents.add(key);
      const evB = effectiveEvent(key, before);
      const evA = effectiveEvent(key, after);
      if (!evB || !evA) continue;
      add(`events.${key}.enabled`, evB.enabled, evA.enabled);
      add(`events.${key}.urgency`, evB.urgency, evA.urgency);
      for (const audience of AUDIENCES) {
        if (!evA.channels[audience] && !evB.channels[audience]) continue;
        add(`events.${key}.channels.${audience}`, listText(evB.channels[audience]), listText(evA.channels[audience]));
      }
      const oB = before.events?.[key];
      const oA = after.events?.[key];
      for (const who of TEMPLATE_WHO) {
        if (!NOTIFY_EVENTS[key].templates[who]) continue;
        const b = textState(oB, who);
        const a = textState(oA, who);
        if (b !== a) add(`events.${key}.text.${who}`, b, a);
        else if (a === "custom" && !sameText(oB, oA, who)) add(`events.${key}.text.${who}`, "custom", "custom (edited)");
      }
    } else if (path.startsWith("timing.")) {
      const k = path.slice("timing.".length) as keyof INotifySettings["timing"];
      add(path, before.timing[k], after.timing[k]);
    } else if (path.startsWith("routing.")) {
      const k = path.slice("routing.".length) as keyof INotifySettings["routing"];
      add(`${path}.count`, before.routing[k]?.length ?? 0, after.routing[k]?.length ?? 0);
    } else if (path === "testMode.enabled") {
      add(path, before.testMode.enabled, after.testMode.enabled);
    } else if (path === "testMode.emails" || path === "testMode.phones") {
      const k = path === "testMode.emails" ? "emails" : "phones";
      add(`${path}.count`, before.testMode[k]?.length ?? 0, after.testMode[k]?.length ?? 0);
    } else if (path === "willCallLimits") {
      const text = (s: INotifySettings) => s.willCallLimits.map((l) => `${String(l.countyId).slice(-6)}:${l.minutes}`).join(", ") || "none";
      add(path, text(before).slice(0, MAX_LOG_TEXT), text(after).slice(0, MAX_LOG_TEXT));
    }
  }
  if (changes.length > MAX_LOG_CHANGES) {
    const rest = changes.length - (MAX_LOG_CHANGES - 1);
    return [...changes.slice(0, MAX_LOG_CHANGES - 1), { field: "more", before: null, after: `${rest} more changes not shown` }];
  }
  return changes;
};

export const saveSettings = async (input: Record<string, unknown>, actor: JwtPayload) => {
  const { before, after, changedKeys } = await updateNotifySettings(input, actor.id);
  if (changedKeys.length) {
    const changes = describeSettingsChanges(before, after, changedKeys);
    await SystemLogServices.createSystemLogIntoDB({
      actor,
      action: "UPDATE",
      module: "notifications",
      entityType: "NotifySettings",
      entityId: "default",
      description: changes.length ? "Changed notification settings" : "Saved notification settings (no values changed)",
      changes: changes.length
        ? changes
        : [{ field: "settings", before: null, after: changedKeys.join(", ").slice(0, MAX_LOG_TEXT) }],
    });
  }
  return getCatalog();
};

/** Renders a template with sample values (unsaved text may be passed). */
export const previewTemplate = (input: { event?: string; audience?: string; title?: string; body?: string }) => {
  const def = NOTIFY_EVENTS[String(input.event)];
  if (!def) throw new ApiError(StatusCodes.BAD_REQUEST, "Unknown event");
  const who = STAFF_AUDIENCES.includes(input.audience as Audience) ? "staff" : (input.audience as "rider" | "driver" | "user");
  const base = def.templates[who] ?? Object.values(def.templates)[0];
  if (!base) throw new ApiError(StatusCodes.BAD_REQUEST, "No template for this audience");
  const title = renderTemplate(String(input.title ?? base.title).slice(0, 140), SAMPLE_VARS);
  const body = renderTemplate(String(input.body ?? base.body).slice(0, 1000), SAMPLE_VARS);
  return { title, body, sms: `LOGISS RIDES: ${body}`, emailSubject: `LOGISS RIDES: ${title}` };
};

/** Sends the event's staff / user text to the admin themself (bell + their email). */
export const testSend = async (input: { event?: string; channel?: string }, actor: JwtPayload) => {
  const settings = await getNotifySettings();
  const ev = effectiveEvent(String(input.event), settings);
  if (!ev) throw new ApiError(StatusCodes.BAD_REQUEST, "Unknown event");
  const me = await User.findById(actor.id).select("email contact firstName role").lean<{ _id: Types.ObjectId; email?: string; contact?: string; firstName?: string; role: string }>();
  if (!me) throw new ApiError(StatusCodes.NOT_FOUND, "User not found");
  const tpl = ev.templates.staff ?? ev.templates.rider ?? ev.templates.user ?? ev.templates.driver!;
  const title = `[Test] ${renderTemplate(tpl.title, SAMPLE_VARS)}`;
  const body = renderTemplate(tpl.body, SAMPLE_VARS);
  const channel = (["email", "sms", "dashboard"].includes(String(input.channel)) ? String(input.channel) : "dashboard") as "email" | "sms" | "dashboard";
  const to = channel === "email" ? me.email : channel === "sms" ? toE164(me.contact) ?? undefined : `${me.role}`;
  if (!to) throw new ApiError(StatusCodes.BAD_REQUEST, channel === "email" ? "Your account has no email" : "Your account has no valid phone number");
  const row = await NotificationDelivery.create({
    event: ev.key,
    ids: ev.ids,
    audience: "admin",
    channel,
    recipient: me._id,
    to: channel === "email" ? maskEmail(to) : channel === "sms" ? "•••" + to.slice(-4) : to,
    status: channel === "sms" && !smsConfigured() ? "skipped" : "queued",
    reason: channel === "sms" && !smsConfigured() ? "not_configured" : undefined,
    title,
    body,
    urgency: ev.urgency,
    dedupeKey: `test:${ev.key}:${me._id}:${Date.now()}`,
  });
  if (row.status === "queued") {
    await dispatchJob(
      ev,
      { audience: "admin", channel, recipient: me._id, to, title, body, name: me.firstName, staff: [{ _id: me._id, role: me.role }] },
      row._id,
      { entityType: "system", entityId: "test", actor: me._id, dedupe: row.dedupeKey },
    );
  }
  return NotificationDelivery.findById(row._id).lean();
};

export const listDeliveries = async (query: Record<string, unknown>) => {
  const filter: Record<string, unknown> = {};
  for (const k of ["event", "status", "channel", "audience", "entityId"]) {
    if (typeof query[k] === "string" && query[k]) filter[k] = String(query[k]).slice(0, 80);
  }
  if (typeof query.recipient === "string" && Types.ObjectId.isValid(query.recipient)) filter.recipient = new Types.ObjectId(query.recipient);
  if (typeof query.from === "string" || typeof query.to === "string") {
    const range: Record<string, Date> = {};
    if (query.from && !Number.isNaN(Date.parse(String(query.from)))) range.$gte = new Date(String(query.from));
    if (query.to && !Number.isNaN(Date.parse(String(query.to)))) range.$lte = new Date(String(query.to));
    if (Object.keys(range).length) filter.createdAt = range;
  }
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const [data, total, counts] = await Promise.all([
    NotificationDelivery.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate("recipient", "firstName lastName role")
      .lean(),
    NotificationDelivery.countDocuments(filter),
    NotificationDelivery.aggregate<{ _id: string; n: number }>([
      { $match: { createdAt: { $gte: new Date(Date.now() - 24 * 3_600_000) } } },
      { $group: { _id: "$status", n: { $sum: 1 } } },
    ]),
  ]);
  return {
    data,
    pagination: { page, limit, total, totalPage: Math.ceil(total / limit) },
    last24h: Object.fromEntries(counts.map((c) => [c._id, c.n])),
  };
};

/** Super Admin: send a failed / skipped notice again (new delivery row, system log). */
export const resendDelivery = async (id: string, actor: JwtPayload) => {
  if (!Types.ObjectId.isValid(id)) throw new ApiError(StatusCodes.NOT_FOUND, "Delivery not found");
  const old = await NotificationDelivery.findById(id).lean();
  if (!old) throw new ApiError(StatusCodes.NOT_FOUND, "Delivery not found");
  if (old.channel === "dashboard") throw new ApiError(StatusCodes.BAD_REQUEST, "Dashboard notices can't be resent");
  const settings = await getNotifySettings();
  const ev = effectiveEvent(old.event, settings);
  if (!ev) throw new ApiError(StatusCodes.BAD_REQUEST, "Unknown event");
  let to: string | undefined;
  let name: string | undefined;
  if (old.recipient) {
    const p = await User.findById(old.recipient).select("email contact firstName lastName smsConsent").lean<{ email?: string; contact?: string; firstName?: string; smsConsent?: { granted?: boolean; revokedAt?: Date } }>();
    if (!p) throw new ApiError(StatusCodes.NOT_FOUND, "Recipient not found");
    name = p.firstName;
    if (old.channel === "email") to = p.email;
    if (old.channel === "sms") {
      if (!p.smsConsent?.granted || p.smsConsent.revokedAt) throw new ApiError(StatusCodes.BAD_REQUEST, "The person has not agreed to text messages");
      to = toE164(p.contact) ?? undefined;
    }
    if (old.channel !== "push" && !to) throw new ApiError(StatusCodes.BAD_REQUEST, "The person has no address for this channel");
  } else {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Staff routing notices can't be resent; send a test instead");
  }
  if (old.channel === "sms" && !smsConfigured()) throw new ApiError(StatusCodes.BAD_REQUEST, "Text messages are not set up");
  const row = await NotificationDelivery.create({
    ...old,
    _id: new Types.ObjectId(),
    status: "queued",
    reason: undefined,
    attempts: 0,
    sentAt: undefined,
    failedAt: undefined,
    resentBy: new Types.ObjectId(String(actor.id)),
    dedupeKey: `${old.dedupeKey}:resend:${Date.now()}`,
    createdAt: undefined,
    updatedAt: undefined,
  } as never);
  await dispatchJob(
    ev,
    { audience: old.audience, channel: old.channel, recipient: old.recipient ?? null, to, title: old.title, body: old.body, name },
    row._id,
    { entityType: old.entityType, entityId: old.entityId, actor: new Types.ObjectId(String(actor.id)), dedupe: row.dedupeKey },
  );
  await SystemLogServices.createSystemLogIntoDB({
    actor,
    action: "UPDATE",
    module: "notifications",
    entityType: "NotificationDelivery",
    entityId: String(old._id),
    description: `Resent "${old.title}" by ${old.channel}`,
    changes: [{ field: "resent", before: old.status, after: "queued" }],
  });
  return NotificationDelivery.findById(row._id).lean();
};

// ---------- personal preferences ----------

const PREF_CHANNELS = ["push", "email", "sms"] as const;

export const getPreferences = async (userId: string) => {
  const u = await User.findById(userId).select("notificationPrefs smsConsent isPushNotificationEnabled contact").lean<{
    notificationPrefs?: Record<string, Record<string, boolean>>;
    smsConsent?: { granted?: boolean; at?: Date; revokedAt?: Date };
    isPushNotificationEnabled?: boolean;
    contact?: string;
  }>();
  if (!u) throw new ApiError(StatusCodes.NOT_FOUND, "User not found");
  const prefs: Record<string, Record<string, boolean>> = {};
  for (const ch of PREF_CHANNELS) {
    prefs[ch] = Object.fromEntries(CATEGORIES.map((c) => [c, u.notificationPrefs?.[ch]?.[c] !== false]));
  }
  return {
    channels: prefs,
    /** Simple switches (the app's Email / SMS toggles): on if any category is on. */
    email: CATEGORIES.some((c) => prefs.email[c]),
    sms: Boolean(u.smsConsent?.granted && !u.smsConsent?.revokedAt),
    push: u.isPushNotificationEnabled !== false,
    smsConsent: { granted: Boolean(u.smsConsent?.granted && !u.smsConsent?.revokedAt), at: u.smsConsent?.at ?? null },
    hasPhone: Boolean(toE164(u.contact)),
    smsAvailable: smsConfigured(),
    categories: CATEGORIES,
    mandatoryNote: "Security notices (password changes, account suspension, emergencies) are always sent.",
  };
};

/**
 * Body: { email?: boolean, sms?: boolean, push?: boolean,
 *         channels?: { email?: { trip?: false, ... }, sms?: {...}, push?: {...} } }
 * `sms: true` records consent (time + source); `sms: false` revokes it.
 */
export const updatePreferences = async (userId: string, body: Record<string, any>, source: string) => {
  const set: Record<string, unknown> = {};
  if (body.channels && typeof body.channels === "object") {
    for (const ch of PREF_CHANNELS) {
      const v = body.channels[ch];
      if (!v || typeof v !== "object") continue;
      for (const c of CATEGORIES) if (typeof v[c] === "boolean") set[`notificationPrefs.${ch}.${c}`] = v[c];
    }
  }
  if (typeof body.email === "boolean") {
    // Account / security mails stay on; the switch covers the rest.
    for (const c of CATEGORIES) if (c !== "account") set[`notificationPrefs.email.${c}`] = body.email;
  }
  if (typeof body.push === "boolean") set.isPushNotificationEnabled = body.push;
  if (typeof body.sms === "boolean") {
    if (body.sms) {
      set["smsConsent.granted"] = true;
      set["smsConsent.at"] = new Date();
      set["smsConsent.source"] = source.slice(0, 40);
      set["smsConsent.revokedAt"] = null;
    } else {
      set["smsConsent.granted"] = false;
      set["smsConsent.revokedAt"] = new Date();
    }
  }
  if (Object.keys(set).length) await User.updateOne({ _id: new Types.ObjectId(userId) }, { $set: set });
  return getPreferences(userId);
};

/**
 * Staff record a rider's or driver's choice (e.g. said yes to texts on the
 * phone): same switches as the person's own, logged with who recorded it.
 * Riders outside the staff member's data scope are "not found".
 */
export const updatePreferencesForUser = async (userId: string, body: Record<string, any>, actor: JwtPayload) => {
  if (!Types.ObjectId.isValid(userId)) throw new ApiError(StatusCodes.NOT_FOUND, "User not found");
  const target = await User.findById(userId).select("role").lean<{ role: string }>();
  if (!target || ![USER_ROLES.USER, USER_ROLES.DRIVER].includes(target.role as USER_ROLES)) {
    throw new ApiError(StatusCodes.NOT_FOUND, "User not found");
  }
  if (target.role === USER_ROLES.USER) await assertRiderInScope(await getDataScope(actor), userId);
  const before = await getPreferences(userId);
  const after = await updatePreferences(userId, body, `staff:${String(actor.id).slice(-6)}`);
  const changes = (["email", "sms", "push"] as const)
    .filter((k) => before[k] !== after[k])
    .map((k) => ({ field: `notifications.${k}`, before: before[k], after: after[k] }));
  if (changes.length) {
    await SystemLogServices.createSystemLogIntoDB({
      actor,
      action: "UPDATE",
      module: "notifications",
      entityType: "User",
      entityId: userId,
      description: "Changed notification preferences for a user",
      changes,
    });
  }
  return after;
};

export const getPreferencesForUser = async (userId: string, actor: JwtPayload) => {
  if (!Types.ObjectId.isValid(userId)) throw new ApiError(StatusCodes.NOT_FOUND, "User not found");
  const target = await User.findById(userId).select("role").lean<{ role: string }>();
  if (!target || ![USER_ROLES.USER, USER_ROLES.DRIVER].includes(target.role as USER_ROLES)) {
    throw new ApiError(StatusCodes.NOT_FOUND, "User not found");
  }
  if (target.role === USER_ROLES.USER) await assertRiderInScope(await getDataScope(actor), userId);
  return getPreferences(userId);
};

/** Twilio inbound text: STOP revokes, START gives consent back. Matched by phone. */
export const handleInboundSms = async (from: unknown, body: unknown) => {
  const phone = toE164(String(from ?? ""));
  const keyword = smsKeyword(String(body ?? ""));
  if (!phone || !keyword) return { matched: 0 };
  const national = phone.startsWith("+1") ? phone.slice(2) : phone;
  const set =
    keyword === "stop"
      ? { "smsConsent.granted": false, "smsConsent.revokedAt": new Date() }
      : { "smsConsent.granted": true, "smsConsent.at": new Date(), "smsConsent.source": "sms_start", "smsConsent.revokedAt": null };
  const r = await User.updateMany({ contact: { $in: [phone, national, `1${national}`] } }, { $set: set });
  return { matched: r.modifiedCount };
};

// ---------- urgent notices ----------

/**
 * Staff acknowledges an urgent notice: every copy of it counts as handled, and
 * so does the other half of the pair (the alert and its escalation are one
 * event, QA 25 Dec 2026). Repeating it changes nothing and logs nothing.
 */
export const acknowledgeNotice = async (notificationId: string, actor: JwtPayload) => {
  if (!Types.ObjectId.isValid(notificationId)) throw new ApiError(StatusCodes.NOT_FOUND, "Notification not found");
  const row = await Notification.findOne({ _id: notificationId, receiver: actor.id }).lean();
  if (!row) throw new ApiError(StatusCodes.NOT_FOUND, "Notification not found");
  if (row.acknowledgedAt) return { acknowledgedAt: row.acknowledgedAt };
  const now = new Date();
  const alertKey = row.dedupeKey?.startsWith(ESCALATION_PREFIX)
    ? row.dedupeKey.slice(ESCALATION_PREFIX.length)
    : row.dedupeKey;
  const filter = alertKey
    ? { dedupeKey: { $in: [alertKey, `${ESCALATION_PREFIX}${alertKey}`] }, acknowledgedAt: null }
    : { _id: row._id, acknowledgedAt: null };
  await Notification.updateMany(filter as never, {
    $set: { acknowledgedAt: now, acknowledgedBy: new Types.ObjectId(String(actor.id)), read: true },
  });
  if ([USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER].includes(actor.role)) {
    await SystemLogServices.createSystemLogIntoDB({
      actor,
      action: "UPDATE",
      module: "notifications",
      entityType: "Notification",
      entityId: String(row._id),
      description: `Acknowledged "${row.text}"`,
      changes: [{ field: "acknowledgedAt", before: null, after: now.toISOString() }],
    });
  }
  return { acknowledgedAt: now };
};

