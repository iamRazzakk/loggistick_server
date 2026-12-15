// Client QA register 2026-12-14 (QA-02 / QA-03 / QA-12): shows, from the PRODUCTION data,
// why a Personal trip outside Chesterfield could be booked and why Fulton copays look wrong.
//
// Run from the server folder:
//   node scripts/data-fixes/audit-funding-source-policy.cjs            (read only)
//   node scripts/data-fixes/audit-funding-source-policy.cjs --apply    (sets Chesterfield's trip
//        reasons to the client's written policy; backup JSON first, BACKUP_DIR default /root)
//
// Client policy (email 2026-12-14): Medical and Work/Employment inside + outside;
// Personal, Shopping, Community/Recreation inside only.
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const fs = require("fs");
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");
const DAYS = Number((process.argv.find((a) => a.startsWith("--days=")) || "--days=21").split("=")[1]) || 21;

const CHESTERFIELD_POLICY = [
  { test: /medical/i, name: "Medical", inside: "allowed", outside: "allowed" },
  { test: /work|employ/i, name: "Work/Employment", inside: "allowed", outside: "allowed" },
  { test: /personal/i, name: "Personal", inside: "allowed", outside: "blocked" },
  { test: /shop/i, name: "Shopping", inside: "allowed", outside: "blocked" },
  { test: /community|recreation/i, name: "Community/Recreation", inside: "allowed", outside: "blocked" },
];

const v = (x) => (x === undefined || x === null || x === "" ? "(not set → allowed)" : x);
const zoneOf = (b) => {
  const legs = Array.isArray(b.pricingLegs) ? b.pricingLegs : b.pricingLegs ? Object.values(b.pricingLegs) : [];
  const z = legs.map((l) => l && l.zone).filter(Boolean);
  return z.length ? [...new Set(z)].join("+") : "?";
};

(async () => {
  await mongoose.connect(process.env.DATABASE_URL);
  const db = mongoose.connection;
  const counties = await db.collection("counties").find({}).toArray();
  const payers = new Map((await db.collection("payers").find({}).toArray()).map((p) => [String(p._id), p.name]));
  const countyName = new Map(counties.map((c) => [String(c._id), c.name]));
  const eligCol = db.collection("ridereligibilities");

  console.log(`\n=== Funding Sources (${counties.length}) ===`);
  for (const c of counties) {
    const elig = c.eligibility || {};
    const rules = c.programRules || {};
    const listCount = await eligCol.countDocuments({ countyId: c._id }).catch(() => 0);
    console.log(`\n-- ${c.name} (${c._id}) ${c.isActive === false ? "[INACTIVE]" : ""}`);
    console.log(`   payer: ${payers.get(String(c.payersId)) || c.payersId || "-"} | effective ${c.effectiveFrom || "…"} to ${c.effectiveTo || "…"}`);
    console.log(`   Authorization ID required: ${elig.authorizationIdRequired === true} | approved list rows: ${listCount} | admin override: ${elig.allowAdminOverride === true}`);
    console.log(`   copay inside/outside: ${v(c.passengerCopayInside)} / ${v(c.passengerCopayOutside)} | price method: ${c.priceMethod || c.price_method || "-"}`);
    const reasons = rules.tripReasons || [];
    if (!reasons.length) console.log("   trip reasons: NONE configured → every reason allowed everywhere");
    for (const r of reasons) console.log(`   reason "${r.name}": inside=${v(r.inside)} outside=${v(r.outside)}${r.maxMiles ? ` maxMiles=${r.maxMiles}` : ""}`);
  }

  // Recent Personal / Shopping / Community bookings: which Funding Source they were saved under.
  const since = new Date(Date.now() - DAYS * 86400000);
  const recent = await db
    .collection("bookings")
    .find({ createdAt: { $gte: since }, tripReason: { $regex: /personal|shop|community|recreation/i } })
    .project({ tripReason: 1, countyId: 1, payerSource: 1, pricingLegs: 1, passengerCoPay: 1, serviceDate: 1, createdAt: 1, userId: 1, adminOverride: 1 })
    .sort({ createdAt: -1 })
    .limit(50)
    .toArray();
  console.log(`\n=== Personal / Shopping / Community bookings, last ${DAYS} days (${recent.length}) ===`);
  for (const b of recent) {
    console.log(
      `   ${String(b._id)} ${b.serviceDate || ""} reason=${b.tripReason} zone=${zoneOf(b)} fundingSource=${countyName.get(String(b.countyId)) || b.countyId || "-"} payer=${payers.get(String(b.payerSource)) || "-"} copay=${b.passengerCoPay ?? "-"}${b.adminOverride ? " OVERRIDE" : ""}`,
    );
  }

  // Chesterfield trip reasons vs the client's written policy.
  const chesterfield = counties.filter((c) => /chesterfield/i.test(c.name || ""));
  console.log(`\n=== Chesterfield vs client policy ===`);
  for (const c of chesterfield) {
    const reasons = ((c.programRules || {}).tripReasons || []).map((r) => ({ ...r }));
    const next = reasons.map((r) => ({ ...r }));
    const changes = [];
    for (const p of CHESTERFIELD_POLICY) {
      const hit = next.filter((r) => p.test.test(r.name || ""));
      if (!hit.length) {
        next.push({ name: p.name, inside: p.inside, outside: p.outside });
        changes.push(`add "${p.name}" inside=${p.inside} outside=${p.outside}`);
        continue;
      }
      for (const r of hit) {
        if (r.inside !== p.inside || r.outside !== p.outside) {
          changes.push(`"${r.name}": inside ${v(r.inside)}→${p.inside}, outside ${v(r.outside)}→${p.outside}`);
          r.inside = p.inside;
          r.outside = p.outside;
        }
      }
    }
    console.log(`-- ${c.name} (${c._id})`);
    if (!changes.length) {
      console.log("   matches the client policy. If Personal outside still books, check which Funding Source the booking used (list above).");
      continue;
    }
    changes.forEach((x) => console.log(`   CHANGE ${x}`));
    if (!APPLY) {
      console.log("   (read only — run again with --apply to save these changes)");
      continue;
    }
    const backup = `${process.env.BACKUP_DIR || "/root"}/county-${c._id}-tripReasons-backup-${Date.now()}.json`;
    fs.writeFileSync(backup, JSON.stringify({ tripReasons: (c.programRules || {}).tripReasons || null }));
    await db.collection("counties").updateOne({ _id: c._id }, { $set: { "programRules.tripReasons": next } });
    console.log(`   saved (backup: ${backup})`);
  }
  await mongoose.disconnect();
})().catch(async (e) => {
  console.error(e);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
