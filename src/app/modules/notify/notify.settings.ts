/**
 * Notification Management settings (one document) and the effective event
 * definition = catalog default + the admin's overrides.
 */
import { Types } from "mongoose";
import {
  AUDIENCES,
  Audience,
  CHANNELS,
  Channel,
  EventDef,
  NOTIFY_EVENTS,
  Template,
  URGENCIES,
} from "./notify.catalog";
import { DEFAULT_TIMING, EventOverride, INotifySettings, NotifySettings } from "./notify.model";

const CACHE_MS = 30_000;
let cache: { at: number; value: INotifySettings } | null = null;

const defaults = (): INotifySettings => ({
  key: "default",
  events: {},
  timing: { ...DEFAULT_TIMING },
  willCallLimits: [],
  routing: {
    dispatchEmails: [],
    adminEmails: [],
    financeEmails: [],
    systemEmails: [],
    dispatchPhones: [],
    adminPhones: [],
  },
  testMode: { enabled: false, emails: [], phones: [] },
});

/**
 * Event keys contain dots ("trip.pending_review"), so `$set` on
 * `events.<key>` stores them nested: { trip: { pending_review: {...} } }.
 * Turn that back into { "trip.pending_review": {...} }. A path is an event
 * when the catalog knows it; anything else is walked deeper or dropped.
 */
export const flattenEventOverrides = (raw: unknown, prefix = ""): Record<string, EventOverride> => {
  const out: Record<string, EventOverride> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (NOTIFY_EVENTS[path]) {
      if (v && typeof v === "object") out[path] = v as EventOverride;
    } else {
      Object.assign(out, flattenEventOverrides(v, path));
    }
  }
  return out;
};

export const invalidateNotifySettings = () => {
  cache = null;
};

/** A stored settings document (or none) with defaults filled in and event keys flattened. */
export const withSettingsDefaults = (doc: Partial<INotifySettings> | null | undefined): INotifySettings => {
  const base = defaults();
  return doc
    ? {
        ...base,
        ...doc,
        events: flattenEventOverrides(doc.events),
        timing: { ...base.timing, ...(doc.timing ?? {}) },
        routing: { ...base.routing, ...(doc.routing ?? {}) },
        testMode: { ...base.testMode, ...(doc.testMode ?? {}) },
        willCallLimits: doc.willCallLimits ?? [],
      }
    : base;
};

/** Saved settings with defaults filled in (cached 30 s). Never throws. */
export const getNotifySettings = async (): Promise<INotifySettings> => {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const base = defaults();
  try {
    const doc = await NotifySettings.findOne({ key: "default" }).lean<INotifySettings>();
    const value = withSettingsDefaults(doc);
    cache = { at: Date.now(), value };
    return value;
  } catch {
    return base;
  }
};

export type EffectiveEvent = EventDef & { enabled: boolean };

/** Catalog entry with the admin's switches and text applied. */
export const effectiveEvent = (key: string, settings: INotifySettings): EffectiveEvent | null => {
  const def = NOTIFY_EVENTS[key];
  if (!def) return null;
  const o: EventOverride = settings.events?.[key] ?? {};
  const channels: EventDef["channels"] = {};
  for (const audience of AUDIENCES) {
    const base = def.channels[audience];
    if (!base) continue;
    const chosen = o.channels?.[audience];
    // Only channels the matrix allows for this audience can be switched on.
    channels[audience] = chosen ? base.filter((c) => chosen.includes(c)) : base;
  }
  const templates: EventDef["templates"] = { ...def.templates };
  for (const [who, t] of Object.entries(o.templates ?? {})) {
    const k = who as keyof EventDef["templates"];
    const current = templates[k];
    if (!current || !t) continue;
    templates[k] = {
      title: t.title?.trim() || current.title,
      body: t.body?.trim() || current.body,
    };
  }
  return {
    ...def,
    channels,
    templates,
    urgency: o.urgency && URGENCIES.includes(o.urgency) ? o.urgency : def.urgency,
    enabled: o.enabled !== false,
  };
};

const cleanList = (list: unknown, max = 20) =>
  Array.isArray(list)
    ? [...new Set(list.map((v) => String(v ?? "").trim()).filter(Boolean))].slice(0, max)
    : undefined;

/** Keeps only known events / audiences / channels / fields from the request. */
export const sanitizeSettingsUpdate = (input: Record<string, any>) => {
  const update: Record<string, unknown> = {};
  if (input.events && typeof input.events === "object") {
    for (const [key, raw] of Object.entries(input.events as Record<string, any>)) {
      const def = NOTIFY_EVENTS[key];
      if (!def || !raw || typeof raw !== "object") continue;
      const o: EventOverride = {};
      if (typeof raw.enabled === "boolean") o.enabled = raw.enabled;
      if (URGENCIES.includes(raw.urgency)) o.urgency = raw.urgency;
      if (raw.channels && typeof raw.channels === "object") {
        o.channels = {};
        for (const audience of AUDIENCES) {
          const list = raw.channels[audience];
          if (!def.channels[audience] || !Array.isArray(list)) continue;
          o.channels[audience as Audience] = list.filter(
            (c: unknown): c is Channel => CHANNELS.includes(c as Channel) && def.channels[audience]!.includes(c as Channel),
          );
        }
      }
      if (raw.templates && typeof raw.templates === "object") {
        o.templates = {};
        for (const who of ["rider", "driver", "user", "staff"] as const) {
          const t = raw.templates[who] as Partial<Template> | undefined;
          if (!def.templates[who] || !t || typeof t !== "object") continue;
          o.templates[who] = {
            title: typeof t.title === "string" ? t.title.slice(0, 140) : undefined,
            body: typeof t.body === "string" ? t.body.slice(0, 1000) : undefined,
          };
        }
      }
      // Field by field, so a save only changes what was sent: a page opened
      // earlier can't put back old values of fields it didn't touch.
      const base = `events.${key}`;
      if (o.enabled !== undefined) update[`${base}.enabled`] = o.enabled;
      if (o.urgency !== undefined) update[`${base}.urgency`] = o.urgency;
      for (const [audience, list] of Object.entries(o.channels ?? {})) update[`${base}.channels.${audience}`] = list;
      for (const [who, t] of Object.entries(o.templates ?? {})) update[`${base}.templates.${who}`] = t;
    }
  }
  if (input.timing && typeof input.timing === "object") {
    for (const k of Object.keys(DEFAULT_TIMING)) {
      const v = Number(input.timing[k]);
      if (Number.isFinite(v) && v >= 0 && v <= 100_000) update[`timing.${k}`] = Math.round(v);
    }
  }
  if (input.routing && typeof input.routing === "object") {
    for (const k of ["dispatchEmails", "adminEmails", "financeEmails", "systemEmails", "dispatchPhones", "adminPhones"]) {
      const list = cleanList(input.routing[k]);
      if (list) update[`routing.${k}`] = list;
    }
  }
  if (input.testMode && typeof input.testMode === "object") {
    if (typeof input.testMode.enabled === "boolean") update["testMode.enabled"] = input.testMode.enabled;
    const emails = cleanList(input.testMode.emails);
    const phones = cleanList(input.testMode.phones);
    if (emails) update["testMode.emails"] = emails;
    if (phones) update["testMode.phones"] = phones;
  }
  if (Array.isArray(input.willCallLimits)) {
    update.willCallLimits = input.willCallLimits
      .filter((l: any) => l && Types.ObjectId.isValid(String(l.countyId)) && Number(l.minutes) >= 1)
      .slice(0, 200)
      .map((l: any) => ({ countyId: new Types.ObjectId(String(l.countyId)), minutes: Math.round(Number(l.minutes)) }));
  }
  return update;
};

export const updateNotifySettings = async (input: Record<string, any>, actorId?: unknown) => {
  const update = sanitizeSettingsUpdate(input);
  if (actorId && Types.ObjectId.isValid(String(actorId))) update.updatedBy = new Types.ObjectId(String(actorId));
  // The document as it was just before this write (atomic), so the audit log
  // can show before -> after values. Only `key` is set on insert; schema
  // defaults fill the rest of a brand-new document.
  const previous = await NotifySettings.findOneAndUpdate(
    { key: "default" },
    { $set: update, $setOnInsert: { key: "default" } },
    { upsert: true, returnDocument: "before" },
  ).lean<INotifySettings>();
  const doc = await NotifySettings.findOne({ key: "default" }).lean<INotifySettings>();
  invalidateNotifySettings();
  return {
    doc,
    before: withSettingsDefaults(previous),
    after: withSettingsDefaults(doc),
    changedKeys: Object.keys(update).filter((k) => k !== "updatedBy"),
  };
};

/** N-61: the Will Call limit for a Funding Source (or the default). */
export const willCallLimitFor = (settings: INotifySettings, countyId: unknown) =>
  settings.willCallLimits.find((l) => String(l.countyId) === String(countyId ?? ""))?.minutes ??
  settings.timing.willCallResponseMinutes;
