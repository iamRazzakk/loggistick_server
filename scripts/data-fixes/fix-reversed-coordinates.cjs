// Maps audit 2026-12-19 (Trip History map centred near Antarctica, raw
// "lng, lat" in the marker popup). Root cause was the dashboard reading the
// stored GeoJSON pair [longitude, latitude] as [latitude, longitude]; stored
// data written by the app and the dashboard booking form is [lng, lat]. This
// script checks that no stored point is actually reversed, and fixes the ones
// that are.
//
// A point is "reversed" when it reads as [latitude, longitude] for the US
// service area: first value 17..72 (a US latitude, positive) and second value
// -180..-64 (a US longitude, negative). A correct US point is the other way
// round (first negative, second positive), so there is no ambiguity here.
// Points with an impossible latitude (|second| > 90) are listed, not changed.
//
// Run from the server folder:
//   node scripts/data-fixes/fix-reversed-coordinates.cjs           (read only: counts + samples)
//   node scripts/data-fixes/fix-reversed-coordinates.cjs --apply   (swaps them; backup JSON first,
//        BACKUP_DIR default /root)
//
// Collections / fields checked:
//   bookings.pickupLocation, bookings.dropOffLocation, bookings.stopAddress
//   recentaddresses.location
//   users.homeAddress.coordinates
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");

const TARGETS = [
  { collection: "bookings", fields: ["pickupLocation", "dropOffLocation", "stopAddress"] },
  { collection: "recentaddresses", fields: ["location"] },
  { collection: "users", fields: ["homeAddress.coordinates"] },
];

const get = (doc, dotted) => dotted.split(".").reduce((v, k) => (v == null ? v : v[k]), doc);

/** "ok" | "reversed" | "invalid" | null (no point stored). */
const classify = (value) => {
  if (!Array.isArray(value) || value.length < 2) return null;
  const a = Number(value[0]);
  const b = Number(value[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return "invalid";
  if (a === 0 && b === 0) return "invalid";
  if (a >= 17 && a <= 72 && b >= -180 && b <= -64) return "reversed";
  if (Math.abs(a) > 180 || Math.abs(b) > 90) return "invalid";
  return "ok";
};

(async () => {
  await mongoose.connect(process.env.DATABASE_URL);
  const report = [];

  for (const target of TARGETS) {
    const col = mongoose.connection.collection(target.collection);
    const projection = Object.fromEntries(target.fields.map((f) => [f, 1]));
    const reversed = [];
    const invalid = [];
    let checked = 0;
    for await (const doc of col.find({}, { projection })) {
      for (const field of target.fields) {
        const value = get(doc, field);
        const kind = classify(value);
        if (!kind) continue;
        checked += 1;
        if (kind === "reversed") reversed.push({ _id: doc._id, field, before: value.slice(0, 2) });
        else if (kind === "invalid") invalid.push({ _id: doc._id, field, value });
      }
    }
    report.push({ target, reversed, invalid, checked });

    console.log(`\n=== ${target.collection}: ${checked} points checked ===`);
    console.log(`   reversed ([lat, lng] instead of [lng, lat]): ${reversed.length}`);
    for (const r of reversed.slice(0, 15)) {
      console.log(`     ${r._id} ${r.field}: [${r.before.join(", ")}] -> [${r.before[1]}, ${r.before[0]}]`);
    }
    console.log(`   invalid (left as is, check by hand): ${invalid.length}`);
    for (const r of invalid.slice(0, 15)) {
      console.log(`     ${r._id} ${r.field}: ${JSON.stringify(r.value)}`);
    }
  }

  const total = report.reduce((n, r) => n + r.reversed.length, 0);
  if (!APPLY) {
    console.log(`\nRead only. ${total} reversed point(s). Run with --apply to swap them (backup is written first).`);
    await mongoose.disconnect();
    return;
  }
  if (!total) {
    console.log("\nNothing to fix.");
    await mongoose.disconnect();
    return;
  }

  const dir = process.env.BACKUP_DIR || "/root";
  const file = path.join(dir, `backup-reversed-coordinates-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      report.flatMap((r) => r.reversed.map((x) => ({ collection: r.target.collection, ...x }))),
      null,
      1,
    ),
  );
  console.log(`\nBackup: ${file}`);

  let fixed = 0;
  for (const r of report) {
    const col = mongoose.connection.collection(r.target.collection);
    for (const x of r.reversed) {
      // Only if the point is still the reversed one (an edit meanwhile wins).
      const res = await col.updateOne(
        { _id: x._id, [x.field]: x.before },
        { $set: { [x.field]: [x.before[1], x.before[0]] } },
      );
      fixed += res.modifiedCount;
    }
  }
  console.log(`Swapped ${fixed} point(s) to [lng, lat].`);
  await mongoose.disconnect();
})().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
