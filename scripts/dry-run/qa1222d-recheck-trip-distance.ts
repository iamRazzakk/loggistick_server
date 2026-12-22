/**
 * QA 12/22 round 5, item 4 — DRY RUN, READ ONLY. Changes nothing.
 *
 * Old trips kept the distance / price of a wrong point (an older booking form
 * sent a new address text with the previous address's point). This lists the
 * trips whose stored point may be wrong, with the point we would propose, the
 * stored miles / price and (optionally) the miles / price the current pricing
 * code gives. Completed, paid and invoiced trips are flagged.
 *
 * Which trips:
 *   - the trip numbers given (default: the four QA saw, see DEFAULT_TRIPS);
 *   - a trip whose pickup / stop / drop-off point is also used (within 15 m)
 *     for a different address text, by any trip or recent-address row;
 *   - a trip whose point is more than 150 m from the passenger's own
 *     recent-address row for the same text, or whose row is disputed.
 *
 * Proposed point (in this order):
 *   1. the passenger's recent-address row for the same text, when it is
 *      trusted (not disputed, no different address within 15 m of it) and
 *      more than 150 m from the trip's point;
 *   2. with --geocode: Google Places (existing maps service) for the text.
 *   Else none: someone has to look it up.
 *
 * Recomputed miles / price (--reprice): the booking-form pricing code
 * (getTripPrice) with the proposed points (else the stored ones), today's
 * tariff, and WITHOUT the stored map-picked route miles (they were picked for
 * the old point). Uses the Google Routes API like the booking form; no writes.
 *
 * Safety: connects with autoIndex / autoCreate off and a secondary-preferred
 * read preference; every write method of the MongoDB driver's Collection is
 * replaced by one that throws before anything runs (blockDriverWrites). The
 * script itself only calls find / aggregate.
 *
 * Run from the server folder (VPS), output to a file:
 *   npx ts-node --transpile-only scripts/dry-run/qa1222d-recheck-trip-distance.ts > /root/qa1222d-trips.json
 *   npx ts-node --transpile-only scripts/dry-run/qa1222d-recheck-trip-distance.ts --reprice --csv > /root/qa1222d-trips.csv
 * Options:
 *   --trips LOGISS-29B994,29B995   trip numbers to always list (default the QA four)
 *   --since 2026-11-01             only trips created on/after this day (the scan; named trips always)
 *   --reprice                      recompute miles / price (Google Routes, read only)
 *   --geocode                      look up address text with Google Places when no trusted row
 *   --csv                          CSV instead of JSON
 */

export const DEFAULT_TRIPS = ["LOGISS-29B994", "LOGISS-29B995", "LOGISS-29B996", "LOGISS-29BA43"];

/** Same thresholds as the recent-address list (recentAddress.service.ts). */
export const SAME_POINT_METRES = 15;
export const MOVED_POINT_METRES = 150;

type LngLat = [number, number];

/** The few read calls this script makes; anything else is a bug. */
export interface ReadOnlyCursor {
  toArray(): Promise<any[]>;
}
export interface ReadOnlyCollection {
  find(filter: Record<string, unknown>, options?: { projection?: Record<string, 0 | 1> }): ReadOnlyCursor;
  aggregate(pipeline: Record<string, unknown>[]): ReadOnlyCursor;
}
export interface ReadOnlyDb {
  collection(name: string): ReadOnlyCollection;
}

export type PriceQuote = {
  totalPrice: number;
  passengerCoPay: number;
  organizationContribution: number;
  billingMileage: number;
  calculatedRouteMileage: number | null;
  straightLineMileage: number;
};

export type RecheckDeps = {
  db: ReadOnlyDb;
  tripNumbers?: string[];
  since?: Date | null;
  /** getTripPrice in the script; a stub in tests. */
  price?: (input: {
    pickup: LngLat;
    dropoff: LngLat;
    stop?: LngLat;
    countyId?: string;
    userId?: string;
    tripType: "one-way" | "round-trip";
    mobilityRequirements?: string;
    serviceDate?: string;
  }) => Promise<PriceQuote>;
  /** Google Places lookup in the script (only with --geocode). */
  geocode?: (address: string) => Promise<LngLat | null>;
};

// ---- helpers (same rules as recentAddress.service.ts) ----------------------

export const normalizeAddress = (address: string) =>
  address.toLowerCase().replace(/[.,;#]+/g, " ").replace(/\s+/g, " ").trim();

const samePlaceText = (a: string, b: string) => {
  const head = (k: string) => k.split(" ").slice(0, 2).join(" ");
  return a === b || head(a) === head(b);
};

export const metresBetween = (a: number[], b: number[]) => {
  const toRad = Math.PI / 180;
  const x = (b[0] - a[0]) * toRad * Math.cos(((a[1] + b[1]) / 2) * toRad);
  const y = (b[1] - a[1]) * toRad;
  return Math.sqrt(x * x + y * y) * 6371000;
};

const isPoint = (v: unknown): v is LngLat =>
  Array.isArray(v) &&
  v.length >= 2 &&
  typeof v[0] === "number" &&
  typeof v[1] === "number" &&
  Number.isFinite(v[0]) &&
  Number.isFinite(v[1]) &&
  Math.abs(v[0]) <= 180 &&
  Math.abs(v[1]) <= 90 &&
  !(v[0] === 0 && v[1] === 0);

/** "LOGISS-29B994" / "#29b994" -> "29b994" (shared format: last 6 of the id). */
export const tripSuffix = (tripNumber: string) =>
  tripNumber.trim().replace(/^#/, "").replace(/^LOGISS-?/i, "").trim().toLowerCase();

/** Same as src/util/tripNumber.ts (kept local so the core has no app imports). */
export const formatTripNumber = (id: unknown) => {
  const short = String(id ?? "").trim().slice(-6).toUpperCase();
  return short ? `LOGISS-${short}` : "";
};

const latLng = (p?: LngLat | null) => (p ? `${p[1].toFixed(6)}, ${p[0].toFixed(6)}` : "");

type Use = {
  kind: "trip" | "recent";
  id: string;
  userId: string;
  addressKey: string;
  location: LngLat;
  disputed?: boolean;
};

const POINT_FIELDS = [
  { name: "pickup", text: "pickupAddress", point: "pickupLocation" },
  { name: "stop", text: "stopAddressText", point: "stopAddress" },
  { name: "dropOff", text: "dropOffAddress", point: "dropOffLocation" },
] as const;
type PointName = (typeof POINT_FIELDS)[number]["name"];

const TRIP_SCAN_PROJECTION = {
  userId: 1,
  pickupAddress: 1,
  pickupLocation: 1,
  dropOffAddress: 1,
  dropOffLocation: 1,
  stopAddressText: 1,
  stopAddress: 1,
  createdAt: 1,
} as const;

const TRIP_DETAIL_PROJECTION = {
  ...TRIP_SCAN_PROJECTION,
  bookingStatus: 1,
  paymentStatus: 1,
  serviceDate: 1,
  tripType: 1,
  countyId: 1,
  mobilityRequirements: 1,
  totalPrice: 1,
  passengerCoPay: 1,
  organizationContribution: 1,
  originalQuote: 1,
  billingMileage: 1,
  billingMileageSource: 1,
  calculatedRouteMileage: 1,
  straightLineMileage: 1,
  selectedRouteMiles: 1,
} as const;

/** Grid of ~55 m cells so "within 15 m" only compares neighbours. */
const cellOf = (p: LngLat) => [Math.round(p[0] * 2000), Math.round(p[1] * 2000)];
const buildGrid = (uses: Use[]) => {
  const grid = new Map<string, Use[]>();
  for (const u of uses) {
    const [x, y] = cellOf(u.location);
    const key = `${x}:${y}`;
    const list = grid.get(key);
    if (list) list.push(u);
    else grid.set(key, [u]);
  }
  return (p: LngLat) => {
    const [x, y] = cellOf(p);
    const out: Use[] = [];
    for (let dx = -1; dx <= 1; dx += 1)
      for (let dy = -1; dy <= 1; dy += 1) out.push(...(grid.get(`${x + dx}:${y + dy}`) ?? []));
    return out;
  };
};

export type RecheckRow = {
  tripNumber: string;
  bookingId: string;
  serviceDate: string;
  bookingStatus: string;
  tripType: string;
  reasons: string[];
  points: Record<
    PointName,
    { address: string; old: string; proposed: string; proposedSource: string; movedMetres: number | null } | null
  >;
  old: {
    billingMiles: number | null;
    billingMileageSource: string;
    routeMiles: number | null;
    straightLineMiles: number | null;
    selectedRouteMiles: string;
    totalPrice: number | null;
    passengerCoPay: number | null;
    organizationContribution: number | null;
    quotedTotalPrice: number | null;
  };
  recomputed: {
    billingMiles: number | null;
    routeMiles: number | null;
    straightLineMiles: number | null;
    totalPrice: number | null;
    passengerCoPay: number | null;
    organizationContribution: number | null;
    note: string;
  };
  completed: boolean;
  paid: boolean;
  /** The product has no county / agency invoicing (notify catalog N-75): always null. */
  invoiced: null;
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The read-only core: reads trips, recent addresses and payments; returns rows. */
export const recheckTrips = async (deps: RecheckDeps): Promise<RecheckRow[]> => {
  const { db } = deps;
  const bookings = db.collection("bookings");
  const named = (deps.tripNumbers ?? DEFAULT_TRIPS).map(tripSuffix).filter((s) => /^[0-9a-f]{6}$/.test(s));

  // 1. Every trip's address texts + points, and every recent-address row.
  const scanFilter: Record<string, unknown> = deps.since ? { createdAt: { $gte: deps.since } } : {};
  const trips = await bookings.find(scanFilter, { projection: TRIP_SCAN_PROJECTION }).toArray();
  const recents = await db
    .collection("recentaddresses")
    .find({}, { projection: { userId: 1, addressKey: 1, address: 1, location: 1, pointDisputed: 1 } })
    .toArray();

  const uses: Use[] = [];
  for (const t of trips) {
    for (const f of POINT_FIELDS) {
      const text = typeof t[f.text] === "string" ? normalizeAddress(t[f.text]) : "";
      if (text && isPoint(t[f.point])) {
        uses.push({ kind: "trip", id: String(t._id), userId: String(t.userId), addressKey: text, location: t[f.point] });
      }
    }
  }
  const recentUses: Use[] = [];
  for (const r of recents) {
    const key = r.addressKey || (typeof r.address === "string" ? normalizeAddress(r.address) : "");
    if (key && isPoint(r.location)) {
      recentUses.push({
        kind: "recent",
        id: String(r._id),
        userId: String(r.userId),
        addressKey: key,
        location: r.location,
        disputed: Boolean(r.pointDisputed),
      });
    }
  }
  const near = buildGrid([...uses, ...recentUses]);
  /** Another address text (any trip / row) at nearly the same point. */
  const sharedWithOtherText = (u: { addressKey: string; location: LngLat }) =>
    near(u.location).some(
      (o) => !samePlaceText(o.addressKey, u.addressKey) && metresBetween(o.location, u.location) < SAME_POINT_METRES,
    );
  const rowsByOwnerKey = new Map<string, Use[]>();
  for (const r of recentUses) {
    const k = `${r.userId}|${r.addressKey}`;
    rowsByOwnerKey.set(k, [...(rowsByOwnerKey.get(k) ?? []), r]);
  }

  // 2. Which trips to list, and why.
  const reasons = new Map<string, Set<string>>();
  const flag = (id: string, why: string) => {
    const set = reasons.get(id) ?? new Set<string>();
    set.add(why);
    reasons.set(id, set);
  };
  for (const u of uses) {
    if (sharedWithOtherText(u)) flag(u.id, "point_used_for_other_address");
    for (const row of rowsByOwnerKey.get(`${u.userId}|${u.addressKey}`) ?? []) {
      if (row.disputed) flag(u.id, "recent_address_disputed");
      if (metresBetween(row.location, u.location) > MOVED_POINT_METRES) flag(u.id, "far_from_recent_address");
    }
  }
  if (named.length) {
    const hits = await bookings
      .aggregate([
        { $match: { $expr: { $in: [{ $toLower: { $substrCP: [{ $toString: "$_id" }, 18, 6] } }, named] } } },
        { $project: { _id: 1 } },
      ])
      .toArray();
    for (const h of hits) flag(String(h._id), "named_in_qa");
  }
  if (!reasons.size) return [];

  // 3. Full details of those trips, and their payments.
  const { Types } = await import("mongoose");
  const ids = [...reasons.keys()].map((id) => new Types.ObjectId(id));
  const details = await bookings
    .find({ _id: { $in: ids } }, { projection: TRIP_DETAIL_PROJECTION })
    .toArray();
  const payments = await db
    .collection("payments")
    .find({ bookingId: { $in: ids } }, { projection: { bookingId: 1, paymentStatus: 1 } })
    .toArray();
  const paidIds = new Set(payments.filter((p) => p.paymentStatus === "paid").map((p) => String(p.bookingId)));

  const out: RecheckRow[] = [];
  for (const t of details) {
    const id = String(t._id);
    const why = reasons.get(id) ?? new Set<string>();
    const points = {} as RecheckRow["points"];
    const finalPoint: Partial<Record<PointName, LngLat>> = {};
    for (const f of POINT_FIELDS) {
      const old = isPoint(t[f.point]) ? (t[f.point] as LngLat) : null;
      const address = typeof t[f.text] === "string" ? t[f.text] : "";
      if (!old && !address) {
        points[f.name] = null;
        continue;
      }
      const key = address ? normalizeAddress(address) : "";
      let proposed: LngLat | null = null;
      let source = "";
      const trusted = (rowsByOwnerKey.get(`${t.userId}|${key}`) ?? []).find(
        (r) => !r.disputed && !sharedWithOtherText(r),
      );
      if (trusted && old && metresBetween(trusted.location, old) > MOVED_POINT_METRES) {
        proposed = trusted.location;
        source = "recent_address_trusted";
      } else if (deps.geocode && address) {
        const found = await deps.geocode(address).catch(() => null);
        if (found && old && metresBetween(found, old) > MOVED_POINT_METRES) {
          proposed = found;
          source = "google_places";
        } else if (found) {
          source = "google_places_agrees";
        } else {
          source = "google_places_not_found";
        }
      } else if (old && sharedWithOtherText({ addressKey: key, location: old })) {
        source = "none (look up: run with --geocode)";
      }
      if (old) finalPoint[f.name] = proposed ?? old;
      points[f.name] = {
        address,
        old: latLng(old),
        proposed: latLng(proposed),
        proposedSource: source,
        movedMetres: proposed && old ? Math.round(metresBetween(proposed, old)) : null,
      };
    }

    const sel = t.selectedRouteMiles;
    const row: RecheckRow = {
      tripNumber: formatTripNumber(t._id),
      bookingId: id,
      serviceDate: String(t.serviceDate ?? ""),
      bookingStatus: String(t.bookingStatus ?? ""),
      tripType: String(t.tripType ?? ""),
      reasons: [...why].sort(),
      points,
      old: {
        billingMiles: num(t.billingMileage),
        billingMileageSource: String(t.billingMileageSource ?? ""),
        routeMiles: num(t.calculatedRouteMileage),
        straightLineMiles: num(t.straightLineMileage),
        selectedRouteMiles: sel ? [sel.outbound, sel.return].filter((v) => v != null).join(" / ") : "",
        totalPrice: num(t.totalPrice),
        passengerCoPay: num(t.passengerCoPay),
        organizationContribution: num(t.organizationContribution),
        quotedTotalPrice: num(t.originalQuote?.totalPrice),
      },
      recomputed: {
        billingMiles: null,
        routeMiles: null,
        straightLineMiles: null,
        totalPrice: null,
        passengerCoPay: null,
        organizationContribution: null,
        note: deps.price ? "" : "not recomputed (run with --reprice)",
      },
      completed: ["completed", "trip-completed"].includes(String(t.bookingStatus)),
      paid: t.paymentStatus === "paid" || paidIds.has(id),
      invoiced: null,
    };
    if (deps.price && finalPoint.pickup && finalPoint.dropOff) {
      try {
        const q = await deps.price({
          pickup: finalPoint.pickup,
          dropoff: finalPoint.dropOff,
          stop: finalPoint.stop,
          countyId: t.countyId ? String(t.countyId) : undefined,
          userId: t.userId ? String(t.userId) : undefined,
          tripType: t.tripType === "round-trip" ? "round-trip" : "one-way",
          mobilityRequirements: t.mobilityRequirements ? String(t.mobilityRequirements) : undefined,
          serviceDate: typeof t.serviceDate === "string" ? t.serviceDate : undefined,
        });
        Object.assign(row.recomputed, {
          billingMiles: num(q.billingMileage),
          routeMiles: num(q.calculatedRouteMileage),
          straightLineMiles: num(q.straightLineMileage),
          totalPrice: num(q.totalPrice),
          passengerCoPay: num(q.passengerCoPay),
          organizationContribution: num(q.organizationContribution),
          note: "today's tariff; stored map-picked route miles ignored",
        });
      } catch (error) {
        row.recomputed.note = `price failed: ${(error as Error)?.message ?? error}`;
      }
    } else if (deps.price) {
      row.recomputed.note = "no pickup / drop-off point";
    }
    out.push(row);
  }
  return out.sort((a, b) => a.tripNumber.localeCompare(b.tripNumber));
};

// ---- output -----------------------------------------------------------------

const CSV_COLUMNS: [string, (r: RecheckRow) => unknown][] = [
  ["tripNumber", (r) => `#${r.tripNumber}`],
  ["bookingId", (r) => r.bookingId],
  ["serviceDate", (r) => r.serviceDate],
  ["status", (r) => r.bookingStatus],
  ["tripType", (r) => r.tripType],
  ["completed", (r) => r.completed],
  ["paid", (r) => r.paid],
  ["invoiced", () => "n/a"],
  ["reasons", (r) => r.reasons.join(" ")],
  ...(["pickup", "stop", "dropOff"] as PointName[]).flatMap((p): [string, (r: RecheckRow) => unknown][] => [
    [`${p}Address`, (r) => r.points[p]?.address ?? ""],
    [`${p}Old(lat,lng)`, (r) => r.points[p]?.old ?? ""],
    [`${p}Proposed(lat,lng)`, (r) => r.points[p]?.proposed ?? ""],
    [`${p}Source`, (r) => r.points[p]?.proposedSource ?? ""],
    [`${p}MovedM`, (r) => r.points[p]?.movedMetres ?? ""],
  ]),
  ["oldBillingMiles", (r) => r.old.billingMiles ?? ""],
  ["oldMileageSource", (r) => r.old.billingMileageSource],
  ["oldRouteMiles", (r) => r.old.routeMiles ?? ""],
  ["oldSelectedRouteMiles", (r) => r.old.selectedRouteMiles],
  ["oldTotalPrice", (r) => r.old.totalPrice ?? ""],
  ["oldCoPay", (r) => r.old.passengerCoPay ?? ""],
  ["oldQuotedTotal", (r) => r.old.quotedTotalPrice ?? ""],
  ["newBillingMiles", (r) => r.recomputed.billingMiles ?? ""],
  ["newRouteMiles", (r) => r.recomputed.routeMiles ?? ""],
  ["newTotalPrice", (r) => r.recomputed.totalPrice ?? ""],
  ["newCoPay", (r) => r.recomputed.passengerCoPay ?? ""],
  ["note", (r) => r.recomputed.note],
];

const csvCell = (v: unknown) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const toCsv = (rows: RecheckRow[]) =>
  [CSV_COLUMNS.map(([h]) => h).join(","), ...rows.map((r) => CSV_COLUMNS.map(([, get]) => csvCell(get(r))).join(","))].join(
    "\n",
  );

// ---- safety -----------------------------------------------------------------

export const DRIVER_WRITE_METHODS = [
  "insertOne",
  "insertMany",
  "updateOne",
  "updateMany",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "findOneAndUpdate",
  "findOneAndReplace",
  "findOneAndDelete",
  "bulkWrite",
  "createIndex",
  "createIndexes",
  "dropIndex",
  "dropIndexes",
  "drop",
  "rename",
] as const;

/** Makes every write method of a driver Collection prototype throw. */
export const blockDriverWrites = (proto: Record<string, unknown>) => {
  for (const name of DRIVER_WRITE_METHODS) {
    proto[name] = () => {
      throw new Error(`dry run: ${name} is blocked`);
    };
  }
};

// ---- main -------------------------------------------------------------------

const argValue = (argv: string[], name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const main = async () => {
  const argv = process.argv.slice(2);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
  const mongoose = (await import("mongoose")).default;
  blockDriverWrites(mongoose.mongo.Collection.prototype as unknown as Record<string, unknown>);
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  await mongoose.connect(process.env.DATABASE_URL as string, {
    autoIndex: false,
    autoCreate: false,
    readPreference: "secondaryPreferred",
  });

  const tripsArg = argValue(argv, "--trips");
  const sinceArg = argValue(argv, "--since");
  const deps: RecheckDeps = {
    db: mongoose.connection.db as unknown as ReadOnlyDb,
    tripNumbers: tripsArg ? tripsArg.split(",") : DEFAULT_TRIPS,
    since: sinceArg ? new Date(`${sinceArg}T00:00:00Z`) : null,
  };
  if (argv.includes("--reprice")) {
    const { getTripPrice } = await import("../../src/app/modules/booking/pricing/tripQuote");
    deps.price = getTripPrice;
  }
  if (argv.includes("--geocode")) {
    const { autocompletePlaces, getPlaceDetails } = await import("../../src/app/modules/maps");
    deps.geocode = async (address) => {
      const [first] = await autocompletePlaces(address);
      if (!first) return null;
      const d = await getPlaceDetails(first.placeId);
      return d.lat != null && d.lng != null ? [d.lng, d.lat] : null;
    };
  }

  const rows = await recheckTrips(deps);
  process.stdout.write(argv.includes("--csv") ? `${toCsv(rows)}\n` : `${JSON.stringify(rows, null, 2)}\n`);
  const count = (f: (r: RecheckRow) => boolean) => rows.filter(f).length;
  process.stderr.write(
    `dry run: ${rows.length} trip(s) listed; completed ${count((r) => r.completed)}, paid ${count((r) => r.paid)}, ` +
      `with a proposed point ${count((r) => Object.values(r.points).some((p) => p?.proposed))}. Nothing was changed.\n`,
  );
  await mongoose.disconnect();
};

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      process.stderr.write(`dry run failed: ${(error as Error)?.stack ?? error}\n`);
      process.exit(1);
    });
}
