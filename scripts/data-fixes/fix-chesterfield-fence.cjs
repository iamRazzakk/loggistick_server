// One-off data fix: removes the part of Chesterfield's "Extended Service Area" geofence that
// covers Richmond city (made Chesterfield -> Richmond trips price as Inside).
// Run from the server folder: node scripts/data-fixes/fix-chesterfield-fence.cjs [--apply]
// Dry run by default; --apply saves a backup JSON (BACKUP_DIR, default /root) and then writes.
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const fs = require("fs");
const mongoose = require("mongoose");

const RICHMOND = [-77.4297, 37.54]; // 1250 E Marshall St (VCU Medical Center)
const SOUTHLAKE = [-77.606461, 37.499714]; // 400 Southlake Blvd
const APPLY = process.argv.includes("--apply");

const inRing = ([x, y], ring) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
const inPolygon = (p, poly) => inRing(p, poly[0]) && !poly.slice(1).some((h) => inRing(p, h));
const polygonsOf = (g) => (!g ? [] : g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : []);
const inFences = (p, fences) => fences.filter((f) => f.isActive !== false).some((f) => polygonsOf(f.geometry).some((poly) => inPolygon(p, poly)));
const union = (fences) => {
  const active = fences.filter((f) => f.isActive !== false && f.geometry);
  if (!active.length) return undefined;
  if (active.length === 1) return active[0].geometry;
  return { type: "MultiPolygon", coordinates: active.flatMap((f) => polygonsOf(f.geometry)) };
};
const bbox = (poly) => {
  const xs = poly[0].map((c) => c[0]);
  const ys = poly[0].map((c) => c[1]);
  return `lng ${Math.min(...xs).toFixed(3)}..${Math.max(...xs).toFixed(3)}, lat ${Math.min(...ys).toFixed(3)}..${Math.max(...ys).toFixed(3)}`;
};

(async () => {
  await mongoose.connect(process.env.DATABASE_URL);
  const col = mongoose.connection.collection("counties");
  const counties = await col.find({ name: /chesterfield/i }).toArray();
  if (!counties.length) throw new Error("No county/funding source named Chesterfield found");

  for (const county of counties) {
    const fences = county.geofences || [];
    console.log(`\n== ${county.name} (${county._id}) — ${fences.length} geofence(s)`);
    console.log(`   BEFORE: Southlake inside=${inFences(SOUTHLAKE, fences)} | Richmond inside=${inFences(RICHMOND, fences)}`);

    let changed = false;
    const next = fences.map((fence) => {
      const polys = polygonsOf(fence.geometry);
      const keep = [];
      polys.forEach((poly, i) => {
        const coversRichmond = inPolygon(RICHMOND, poly);
        console.log(`   [${fence.name}] part #${i + 1} ${bbox(poly)}${coversRichmond ? "  <-- covers Richmond" : ""}`);
        const isCountyFence = /chesterfield county/i.test(fence.name || "");
        if (coversRichmond && !isCountyFence) changed = true;
        else keep.push(poly);
      });
      if (keep.length === polys.length) return fence;
      if (!keep.length) return { ...fence, isActive: false };
      return { ...fence, geometry: keep.length === 1 ? { type: "Polygon", coordinates: keep[0] } : { type: "MultiPolygon", coordinates: keep } };
    });

    if (inFences(RICHMOND, next)) {
      console.log("   !! Richmond is still inside after removing non-county parts (the 'Chesterfield County' fence itself covers it). Not changing this one.");
      continue;
    }
    if (!changed) {
      console.log("   Nothing to change.");
      continue;
    }
    console.log(`   AFTER:  Southlake inside=${inFences(SOUTHLAKE, next)} | Richmond inside=${inFences(RICHMOND, next)}`);

    if (!APPLY) {
      console.log("   (dry run — run again with --apply to save)");
      continue;
    }
    const backup = `${process.env.BACKUP_DIR || "/root"}/county-${county._id}-geofences-backup-${Date.now()}.json`;
    fs.writeFileSync(backup, JSON.stringify({ geofences: county.geofences, coversAreasGeoJSON: county.coversAreasGeoJSON }));
    console.log(`   backup saved: ${backup}`);
    await col.updateOne(
      { _id: county._id },
      { $set: { geofences: next, coversAreasGeoJSON: union(next), updatedAt: new Date() } },
    );
    console.log("   SAVED.");
  }
  await mongoose.disconnect();
})().catch(async (e) => {
  console.error("ERROR:", e.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
