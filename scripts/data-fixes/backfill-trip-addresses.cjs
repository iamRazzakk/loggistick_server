// Client QA register 2026-12-14 (QA-15, item 23): trips that show coordinates
// instead of a street address, and addresses with the house number twice
// ("400, 400 Southlake Blvd").
//
// Run from the server folder:
//   node scripts/data-fixes/backfill-trip-addresses.cjs              (read only: counts + samples)
//   node scripts/data-fixes/backfill-trip-addresses.cjs --apply      (fixes them; backup JSON first,
//        BACKUP_DIR default /root)
//   --limit=500   at most this many trips to reverse geocode in one run (default 500)
//
// Missing text is looked up with the Google Geocoding API (GOOGLE_MAPS_API_KEY,
// the server key; the API must be enabled for it). A point Google cannot name
// is left as it is (the dashboard then reverse geocodes it on screen).
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");
const LIMIT = Number((process.argv.find((a) => a.startsWith("--limit=")) || "--limit=500").split("=")[1]) || 500;
const KEY = process.env.GOOGLE_MAPS_API_KEY;

// Same rule as src/util/addressText.ts (kept in step by hand).
const normalizeAddressText = (value) => {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return text;
  const deduped = text.replace(/^(\d+[A-Za-z]?(?:-\d+)?)\s*,\s*\1\s+/, "$1 ");
  const out = [];
  for (const part of deduped.split(",").map((p) => p.trim()).filter(Boolean)) {
    const prev = out[out.length - 1];
    if (prev && prev.toLowerCase() === part.toLowerCase()) continue;
    if (prev && /^\d+[A-Za-z]?$/.test(prev) && part.toLowerCase().startsWith(`${prev.toLowerCase()} `)) {
      out[out.length - 1] = part;
      continue;
    }
    out.push(part);
  }
  return out.join(", ");
};

// Text that is only numbers / commas / dots / minus = coordinates, not an address.
const looksLikeCoordinates = (text) => /^[\s\d.,\-+\[\]()]+$/.test(String(text || ""));

const pointOf = (value) => {
  const c = Array.isArray(value) ? value : value && Array.isArray(value.coordinates) ? value.coordinates : null;
  if (!c || c.length < 2) return null;
  const [lng, lat] = c.map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
};

const FIELDS = [
  { text: "pickupAddress", point: "pickupLocation" },
  { text: "dropOffAddress", point: "dropOffLocation" },
  { text: "stopAddressText", point: "stopAddress" },
];

const geocodeCache = new Map();
const reverseGeocode = async ({ lat, lng }) => {
  const key = `${lat.toFixed(6)},${lng.toFixed(6)}`;
  if (geocodeCache.has(key)) return geocodeCache.get(key);
  const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&result_type=street_address|premise|route&key=${KEY}`;
  const res = await fetch(url);
  const data = await res.json();
  if (data.status === "REQUEST_DENIED" || data.status === "OVER_QUERY_LIMIT") {
    throw new Error(`Google Geocoding: ${data.status} ${data.error_message || ""}`.trim());
  }
  const text = data.results && data.results[0] ? normalizeAddressText(data.results[0].formatted_address) : null;
  geocodeCache.set(key, text);
  return text;
};

(async () => {
  await mongoose.connect(process.env.DATABASE_URL);
  const bookings = mongoose.connection.collection("bookings");

  // Saved text with the number twice (or a part repeated), and points with no text.
  const projection = Object.fromEntries(FIELDS.flatMap((f) => [[f.text, 1], [f.point, 1]]));
  const toClean = [];
  const toGeocode = [];
  for await (const b of bookings.find({}, { projection })) {
    const set = {};
    const missing = [];
    for (const f of FIELDS) {
      const text = b[f.text];
      const point = pointOf(b[f.point]);
      if (typeof text === "string" && text.trim() && !looksLikeCoordinates(text)) {
        const clean = normalizeAddressText(text);
        if (clean !== text) set[f.text] = clean;
      } else if (point) {
        missing.push({ field: f.text, point });
      }
    }
    if (Object.keys(set).length) toClean.push({ _id: b._id, before: b, set });
    if (missing.length) toGeocode.push({ _id: b._id, before: b, missing });
  }

  console.log(`\n=== Address text with a repeated number / part: ${toClean.length} trips ===`);
  for (const row of toClean.slice(0, 15)) {
    for (const [field, value] of Object.entries(row.set)) {
      console.log(`   ${row._id} ${field}: "${row.before[field]}" → "${value}"`);
    }
  }
  console.log(`\n=== Trips with coordinates but no address text: ${toGeocode.length} trips ===`);
  for (const row of toGeocode.slice(0, 15)) {
    console.log(`   ${row._id} ${row.missing.map((m) => `${m.field} @ ${m.point.lat},${m.point.lng}`).join(" | ")}`);
  }

  if (!APPLY) {
    console.log("\nRead only. Run with --apply to fix (backup is written first).");
    await mongoose.disconnect();
    return;
  }

  const dir = process.env.BACKUP_DIR || "/root";
  const file = path.join(dir, `backup-trip-addresses-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      [...toClean, ...toGeocode].map((r) => ({ _id: r._id, ...Object.fromEntries(FIELDS.map((f) => [f.text, r.before[f.text] ?? null])) })),
      null,
      1,
    ),
  );
  console.log(`\nBackup: ${file}`);

  let cleaned = 0;
  for (const row of toClean) {
    const res = await bookings.updateOne({ _id: row._id }, { $set: row.set });
    cleaned += res.modifiedCount;
  }
  console.log(`Cleaned address text on ${cleaned} trips.`);

  if (!KEY) {
    console.log("GOOGLE_MAPS_API_KEY is not set: no reverse geocoding done.");
  } else {
    let named = 0;
    let unnamed = 0;
    for (const row of toGeocode.slice(0, LIMIT)) {
      const set = {};
      for (const m of row.missing) {
        try {
          const text = await reverseGeocode(m.point);
          if (text) set[m.field] = text;
          else unnamed += 1;
        } catch (error) {
          console.error(`Stopped: ${error.message}`);
          console.log(`Named ${named} addresses before stopping.`);
          await mongoose.disconnect();
          process.exit(1);
        }
      }
      if (Object.keys(set).length) {
        // Only where the text is still missing (a trip edited meanwhile keeps its own).
        const filter = { _id: row._id, $and: Object.keys(set).map((f) => ({ $or: [{ [f]: { $exists: false } }, { [f]: null }, { [f]: "" }, { [f]: { $regex: /^[\s\d.,\-+\[\]()]+$/ } }] })) };
        const res = await bookings.updateOne(filter, { $set: set });
        if (res.modifiedCount) named += Object.keys(set).length;
      }
    }
    console.log(`Named ${named} addresses; ${unnamed} points had no street address.`);
    if (toGeocode.length > LIMIT) console.log(`${toGeocode.length - LIMIT} trips left: run again.`);
  }
  await mongoose.disconnect();
})().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
