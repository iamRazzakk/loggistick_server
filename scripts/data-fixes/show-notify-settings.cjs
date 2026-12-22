// QA-14 (2026-12-18): prints the saved Notification Management settings (the
// single NotifySettings document), so "was this reset?" can be answered from
// the database itself.
//
// READ ONLY. Run from the server folder:
//   node scripts/data-fixes/show-notify-settings.cjs
//
// Prints:
//  1. Document id, createdAt, updatedAt, updatedBy (name / role).
//  2. Every saved event override. Event keys contain dots, so they are stored
//     nested ({ trip: { pending_review: {...} } }); they are flattened back
//     here the same way the server does. If the built catalog
//     (dist/app/modules/notify/notify.catalog.js) is present, labels and
//     catalog defaults are shown too.
//  3. Timing (saved values).
//  4. Routing list counts (no addresses), Will Call limits, test mode.
// Nothing is changed.
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const path = require("path");
const mongoose = require("mongoose");

let CATALOG = null;
try {
  CATALOG = require(path.join(process.cwd(), "dist/app/modules/notify/notify.catalog.js")).NOTIFY_EVENTS;
} catch {
  /* not built: flatten by shape only */
}

const OVERRIDE_FIELDS = ["enabled", "urgency", "channels", "templates"];
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);

// Same rule as flattenEventOverrides: a path is an event when the catalog
// knows it. Without the catalog: when the object holds override fields.
const isEvent = (p, v) =>
  CATALOG ? Boolean(CATALOG[p]) : isObj(v) && Object.keys(v).some((k) => OVERRIDE_FIELDS.includes(k));

const flatten = (raw, prefix = "", out = {}, stray = []) => {
  if (!isObj(raw)) {
    if (prefix) stray.push(prefix);
    return { out, stray };
  }
  for (const [k, v] of Object.entries(raw)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (isEvent(p, v)) {
      if (isObj(v)) out[p] = v;
    } else flatten(v, p, out, stray);
  }
  return { out, stray };
};

const short = (s, n = 60) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}...` : t;
};
const iso = (d) => (d instanceof Date ? d.toISOString() : String(d ?? "none"));

(async () => {
  await mongoose.connect(process.env.DATABASE_URL);
  const db = mongoose.connection;
  const docs = await db.collection("notifysettings").find({}).toArray();
  console.log(`NotifySettings documents: ${docs.length}   (catalog ${CATALOG ? "loaded from dist" : "not found: no labels/defaults"})`);
  for (const d of docs) if (d.key !== "default") console.log(`  extra document (ignored by the server): _id ${d._id} key ${d.key}`);
  const doc = docs.find((d) => d.key === "default");
  if (!doc) {
    console.log('No document with key "default": the server uses catalog defaults for everything.');
    await mongoose.disconnect();
    return;
  }

  // 1. Document
  let by = "none";
  if (doc.updatedBy) {
    const u = await db.collection("users").findOne({ _id: doc.updatedBy }, { projection: { firstName: 1, lastName: 1, role: 1 } });
    by = u ? `${u.firstName ?? ""} ${u.lastName ?? ""} (${u.role}) ${doc.updatedBy}` : `${doc.updatedBy} (user not found)`;
  }
  console.log(`\n1. Document ${doc._id}`);
  console.log(`   createdAt ${iso(doc.createdAt)}`);
  console.log(`   updatedAt ${iso(doc.updatedAt)}`);
  console.log(`   updatedBy ${by}`);

  // 2. Event overrides
  const { out: events, stray } = flatten(doc.events);
  const keys = Object.keys(events).sort();
  console.log(`\n2. Saved event overrides: ${keys.length} (other events use catalog defaults)`);
  for (const key of keys) {
    const o = events[key];
    const def = CATALOG ? CATALOG[key] : null;
    console.log(`   ${key}${def ? `  "${def.label}"${def.mandatory ? "  [mandatory]" : ""}` : ""}`);
    console.log(`      enabled  ${o.enabled === undefined ? "(not saved) -> on" : o.enabled}`);
    console.log(`      urgency  ${o.urgency ?? "(not saved)"}${def ? `   default ${def.urgency}` : ""}`);
    const audiences = new Set([...Object.keys(o.channels ?? {}), ...Object.keys(def?.channels ?? {})]);
    for (const a of audiences) {
      const saved = o.channels?.[a];
      const dflt = def?.channels?.[a];
      console.log(
        `      channels.${a}  ${Array.isArray(saved) ? saved.join(", ") || "none" : "(not saved)"}${dflt ? `   default ${dflt.join(", ") || "none"}` : ""}`,
      );
    }
    for (const [who, t] of Object.entries(o.templates ?? {})) {
      if (!t || (!String(t.title ?? "").trim() && !String(t.body ?? "").trim())) continue;
      console.log(`      text.${who}  custom  title "${short(t.title)}"  body "${short(t.body)}"`);
    }
  }
  console.log(`   Unknown paths under events (ignored by the server): ${stray.length ? stray.join(", ") : "none"}`);

  // 3. Timing
  console.log("\n3. Timing (saved values; a missing key means the server default)");
  for (const [k, v] of Object.entries(doc.timing ?? {})) console.log(`   ${k.padEnd(32)} ${v}`);

  // 4. Routing, Will Call limits, test mode
  console.log("\n4. Routing (counts only)");
  for (const k of ["dispatchEmails", "adminEmails", "financeEmails", "systemEmails", "dispatchPhones", "adminPhones"]) {
    console.log(`   ${k.padEnd(16)} ${Array.isArray(doc.routing?.[k]) ? doc.routing[k].length : "(not saved)"}`);
  }
  const limits = doc.willCallLimits ?? [];
  console.log(`   willCallLimits   ${limits.length}${limits.length ? `: ${limits.map((l) => `${l.countyId}=${l.minutes}m`).join(", ")}` : ""}`);
  console.log(
    `   testMode         enabled ${Boolean(doc.testMode?.enabled)}  emails ${doc.testMode?.emails?.length ?? 0}  phones ${doc.testMode?.phones?.length ?? 0}`,
  );

  console.log("\nNothing was changed.");
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
